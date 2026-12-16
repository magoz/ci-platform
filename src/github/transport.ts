import { Clock, Context, Duration, Effect, Layer, Option, Ref, Schema } from 'effect'
import { Headers, HttpClient, HttpClientRequest } from 'effect/http'
import type { HttpClientResponse } from 'effect/http'
import type { Redacted } from 'effect'
import {
  GitHubBudgetExhausted,
  GitHubRateLimited,
  GitHubRequestFailed,
  GitHubUnexpected,
  GitHubUnreachable
} from './errors.ts'
import type { GitHubError } from './errors.ts'
import { GitHubToken } from './token.ts'

export type GitHubMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** One REST call: its method, its path under the API root (`repos/acme/web/pulls/5`), its body. */
export type GitHubRequest = {
  readonly method: GitHubMethod
  readonly path: string
  readonly body?: Schema.Json | undefined
  /** Statuses besides 2xx that are an answer, not a failure (a 404 that means "not set"). */
  readonly accept?: ReadonlyArray<number> | undefined
  /**
   * A GET's answer known from elsewhere (the minter's ETag cache), asked with as if kept, when
   * `merge-queue` keeps none for the path: an unchanged answer is then a free 304 from the first
   * read.
   */
  readonly seed?: { readonly etag: string; readonly body: Schema.Json } | undefined
}

/** GitHub's answer: its status, and its JSON body when it had one. */
export type GitHubResponse = {
  readonly status: number
  readonly body: Option.Option<Schema.Json>
}

/** How much of GitHub's quota `merge-queue` used and has left, for `/api/status`. */
export type GitHubUsage = {
  /** Requests GitHub counted against the quota in the current hour (a 304 costs nothing). */
  readonly used: number
  readonly budget: number
  /** GitHub's last `x-ratelimit-remaining`, when a response carried it. */
  readonly remaining: Option.Option<number>
  /** No request goes out before this (epoch ms), after a limit or a backoff. */
  readonly blockedUntil: Option.Option<number>
}

export type GitHubTransportOperations = {
  readonly request: (request: GitHubRequest) => Effect.Effect<GitHubResponse, GitHubError>
  readonly usage: Effect.Effect<GitHubUsage>
}

/**
 * GitHub's REST API, as `merge-queue` calls it: authenticated with the owner's token
 * (`GitHubToken`), every GET conditional on the ETag of its last answer (a 304 costs no quota), and
 * held back while the owner's quota is near its floor (it is shared with the minter and Panel),
 * after GitHub asks for a backoff, or once `merge-queue`'s own hourly budget is spent.
 */
export class GitHubTransport extends Context.Service<GitHubTransport, GitHubTransportOperations>()(
  '@merge-queue/GitHubTransport'
) {}

export type GitHubTransportConfig = {
  readonly baseUrl: string
  /** `merge-queue`'s own ceiling on quota-counted requests per hour. */
  readonly budgetPerHour: number
  /** Below this `x-ratelimit-remaining`, nothing goes out until GitHub's reset. */
  readonly rateLimitFloor: number
  /** How many answers the ETag cache keeps (the least recently used go first). */
  readonly etagEntries: number
  /** A request with no answer by then failed (as unreachable). */
  readonly requestTimeout: Duration.Duration
}

export const defaultTransportConfig: GitHubTransportConfig = {
  baseUrl: 'https://api.github.com',
  budgetPerHour: 1500,
  rateLimitFloor: 500,
  etagEntries: 2000,
  requestTimeout: Duration.seconds(30)
}

const hour = 3_600_000

// A secondary limit's or an unexplained 429's first backoff, when GitHub gives no `retry-after`;
// each one in a row doubles it, up to the cap.
const firstBackoff = 60_000

const maxBackoff = 15 * 60_000

type Cached = { readonly etag: string; readonly body: Option.Option<Schema.Json> }

type Sent = {
  readonly response: HttpClientResponse.HttpClientResponse
  readonly cached: Cached | undefined
}

type State = {
  readonly etags: ReadonlyMap<string, Cached>
  readonly windowStart: number
  /** Requests counted this hour, the ones still in flight included (reserved at admission). */
  readonly used: number
  readonly remaining: Option.Option<number>
  readonly blockedUntil: Option.Option<number>
  /** Limits hit in a row without a guiding header: each doubles the next backoff. */
  readonly backoffs: number
}

const ErrorBody = Schema.Struct({ message: Schema.String })

const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody)

const headerNumber = (headers: Headers.Headers, name: string) =>
  Headers.get(headers, name).pipe(
    Option.map(Number),
    Option.filter(value => Number.isFinite(value))
  )

const readBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.text.pipe(
    Effect.map(text => (text.trim() === '' ? Option.none() : Option.some(text))),
    Effect.flatMap(text =>
      Option.match(text, {
        onNone: () => Effect.succeedNone,
        onSome: value =>
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(value).pipe(Effect.asSome)
      })
    )
  )

/** The cache with `cached` as its most recently used entry, trimmed to `max`. */
const withCached = (
  etags: ReadonlyMap<string, Cached>,
  path: string,
  cached: Cached,
  max: number
) => {
  const next = new Map(etags)

  next.delete(path)
  next.set(path, cached)

  for (const key of next.keys()) {
    if (next.size <= max) break
    next.delete(key)
  }

  return next
}

type Admission =
  | { readonly admitted: true; readonly cached: Cached | undefined }
  | { readonly admitted: false; readonly error: GitHubRateLimited | GitHubBudgetExhausted }

/** The live transport on `HttpClient`, with `config`. */
export const makeGitHubTransport = (config: GitHubTransportConfig) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const token = yield* GitHubToken
    const start = yield* Clock.currentTimeMillis

    const state = yield* Ref.make<State>({
      etags: new Map(),
      windowStart: start,
      used: 0,
      remaining: Option.none(),
      blockedUntil: Option.none(),
      backoffs: 0
    })

    // One step, so two requests can never both take the last of the budget: the window rolls
    // over, a block or a spent budget refuses, and an admitted request reserves its count (a 304
    // gives it back) and reads its cached ETag.
    const admit = (call: GitHubRequest) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(now =>
          Ref.modify(state, (current): readonly [Admission, State] => {
            const fresh =
              now - current.windowStart >= hour
                ? { ...current, windowStart: now, used: 0 }
                : current

            const blocked = Option.filter(fresh.blockedUntil, until => until > now)

            if (Option.isSome(blocked)) {
              const error = new GitHubRateLimited({
                until: blocked.value,
                message: 'GitHub asked to wait, or the quota is near its floor'
              })

              return [{ admitted: false, error }, fresh]
            }

            if (fresh.used >= config.budgetPerHour) {
              const error = new GitHubBudgetExhausted({
                until: fresh.windowStart + hour,
                used: fresh.used,
                budget: config.budgetPerHour
              })

              return [{ admitted: false, error }, fresh]
            }

            const seeded =
              call.seed === undefined
                ? undefined
                : { etag: call.seed.etag, body: Option.some(call.seed.body) }

            const cached =
              call.method === 'GET' ? (fresh.etags.get(call.path) ?? seeded) : undefined

            return [
              { admitted: true, cached },
              { ...fresh, used: fresh.used + 1, blockedUntil: Option.none() }
            ]
          })
        ),
        Effect.flatMap(admission =>
          admission.admitted ? Effect.succeed(admission.cached) : Effect.fail(admission.error)
        )
      )

    const send = (
      call: GitHubRequest,
      secret: Redacted.Redacted<string>,
      cached: Cached | undefined
    ): Effect.Effect<Sent, GitHubUnreachable> => {
      const base = HttpClientRequest.make(call.method)(`${config.baseUrl}/${call.path}`).pipe(
        HttpClientRequest.setHeaders({
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'magoz-ci'
        }),
        HttpClientRequest.bearerToken(secret)
      )

      const conditional =
        cached === undefined
          ? base
          : HttpClientRequest.setHeader(base, 'if-none-match', cached.etag)

      const withBody =
        call.body === undefined
          ? conditional
          : HttpClientRequest.bodyJsonUnsafe(conditional, call.body)

      const unreachable = (message: string) =>
        new GitHubUnreachable({ method: call.method, path: call.path, message })

      return client.execute(withBody).pipe(
        Effect.mapError(error => unreachable(error.message)),
        Effect.timeoutOrElse({
          duration: config.requestTimeout,
          orElse: () =>
            Effect.fail(unreachable(`no answer within ${Duration.format(config.requestTimeout)}`))
        }),
        Effect.map(response => ({ response, cached }))
      )
    }

    const request = (call: GitHubRequest): Effect.Effect<GitHubResponse, GitHubError> =>
      Effect.gen(function* () {
        const first = yield* send(call, yield* token.current, yield* admit(call))

        // A refused token: the ETags belong to it (another login may see other answers), so they
        // go; `gh` is asked again once (a login since), and the request tried once more, counted.
        const { response, cached } =
          first.response.status === 401
            ? yield* Effect.gen(function* () {
                yield* Ref.update(state, current => ({ ...current, etags: new Map() }))

                const secret = yield* token.refresh

                return yield* send(call, secret, yield* admit(call))
              })
            : first

        const now = yield* Clock.currentTimeMillis
        // The quota `merge-queue` watches is the REST one (`core`): GraphQL has its own
        // (`graphql`), whose numbers and limits must not hold back REST calls (a GraphQL answer
        // with no header is GraphQL's all the same).
        const resource = Headers.get(response.headers, 'x-ratelimit-resource')

        const core = Option.match(resource, {
          onNone: () => call.path !== 'graphql',
          onSome: name => name === 'core'
        })

        const remaining = headerNumber(response.headers, 'x-ratelimit-remaining').pipe(
          Option.filter(() => core)
        )

        const resetAt = headerNumber(response.headers, 'x-ratelimit-reset').pipe(
          Option.map(seconds => seconds * 1000)
        )

        const reset = Option.filter(resetAt, () => core)

        const retryAfter = headerNumber(response.headers, 'retry-after').pipe(
          Option.map(seconds => now + seconds * 1000)
        )

        const body =
          response.status === 304
            ? Option.flatMap(Option.fromNullishOr(cached), entry => entry.body)
            : yield* readBody(response).pipe(
                Effect.mapError(
                  () =>
                    new GitHubUnexpected({
                      method: call.method,
                      path: call.path,
                      message: `answered ${response.status} with a body that is not JSON`
                    })
                )
              )

        const message = Option.flatMap(body, decodeErrorBody).pipe(
          Option.map(error => error.message),
          Option.getOrElse(() => '')
        )

        const limited =
          response.status === 429 ||
          (response.status === 403 &&
            (Option.contains(remaining, 0) || /rate limit/iu.test(message)))

        const etag = Headers.get(response.headers, 'etag')

        const settled = yield* Ref.modify(state, current => {
          // A limit with no guiding header backs off longer each time in a row.
          const backoff = Math.min(firstBackoff * 2 ** current.backoffs, maxBackoff)
          const guided = Option.orElse(retryAfter, () => resetAt)
          const limitedUntil = Option.getOrElse(guided, () => now + backoff)

          // A limit on another quota fails its own call only.
          const blockedUntil = limited
            ? Option.some(limitedUntil).pipe(Option.filter(() => core))
            : Option.filter(reset, () =>
                Option.exists(remaining, value => value <= config.rateLimitFloor)
              )

          // A fresh answer is kept; a 304 makes its kept answer the most recently used.
          const kept: Cached | undefined =
            call.method === 'GET' && response.status === 200 && Option.isSome(etag)
              ? { etag: etag.value, body }
              : response.status === 304
                ? cached
                : undefined

          const etags =
            kept === undefined
              ? current.etags
              : withCached(current.etags, call.path, kept, config.etagEntries)

          const unguided = limited && Option.isNone(guided)

          const next: State = {
            ...current,
            // A 304 gives back its count (never below zero: the window may have rolled over since).
            used: response.status === 304 ? Math.max(0, current.used - 1) : current.used,
            remaining: Option.orElse(remaining, () => current.remaining),
            blockedUntil: Option.orElse(blockedUntil, () => current.blockedUntil),
            backoffs: !core
              ? current.backoffs
              : unguided
                ? current.backoffs + 1
                : limited
                  ? current.backoffs
                  : 0,
            etags
          }

          return [limitedUntil, next] as const
        })

        if (limited) {
          return yield* new GitHubRateLimited({
            until: settled,
            message: message === '' ? `GitHub answered ${response.status}` : message
          })
        }

        const ok =
          (response.status >= 200 && response.status < 300) ||
          response.status === 304 ||
          (call.accept ?? []).includes(response.status)

        if (!ok) {
          return yield* new GitHubRequestFailed({
            method: call.method,
            path: call.path,
            status: response.status,
            message
          })
        }

        return { status: response.status === 304 ? 200 : response.status, body }
      })

    const usage = Ref.get(state).pipe(
      Effect.map(current => ({
        used: current.used,
        budget: config.budgetPerHour,
        remaining: current.remaining,
        blockedUntil: current.blockedUntil
      }))
    )

    return { request, usage }
  })

/** The live transport with the default config. */
export const GitHubTransportLive = Layer.effect(GitHubTransport)(
  makeGitHubTransport(defaultTransportConfig)
)

/** Decodes a response's body as `schema`, or fails as unexpected. */
export const decodeBody =
  <S extends Schema.Top>(schema: S, request: Pick<GitHubRequest, 'method' | 'path'>) =>
  (response: GitHubResponse): Effect.Effect<S['Type'], GitHubUnexpected, S['DecodingServices']> =>
    Option.match(response.body, {
      onNone: () =>
        Effect.fail(
          new GitHubUnexpected({ ...request, message: `answered ${response.status} with no body` })
        ),
      onSome: body =>
        Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError(
            error =>
              new GitHubUnexpected({ ...request, message: `unreadable answer: ${error.message}` })
          )
        )
    })
