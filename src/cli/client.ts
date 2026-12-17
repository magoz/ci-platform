import { Context, Effect, Layer, Option, Schema } from 'effect'
import type { Redacted } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { Health } from '../api/health.ts'
import { ApiError, ApiErrorReason, EntryLog } from '../api/merges.ts'
import type { MergeBody, MoveBody } from '../api/merges.ts'
import { Status, StatusEntry, StatusQueue } from '../api/status.ts'
import { ParityReport } from '../gate/parity.ts'

/** The service refused the request: its status and `{ error, detail }`. */
export class ServiceRefused extends Schema.TaggedError<ServiceRefused>()('ServiceRefused', {
  status: Schema.Int,
  reason: ApiErrorReason,
  detail: Schema.String
}) {
  override get message() {
    return `${this.reason}: ${this.detail}`
  }
}

/** The service did not answer, or answered what is not its API. */
export class ServiceUnreachable extends Schema.TaggedError<ServiceUnreachable>()(
  'ServiceUnreachable',
  {
    message: Schema.String
  }
) {}

/**
 * The service answered what this CLI cannot read, and the two are not the same release: `cli` and
 * `service` are their package versions (`0.1.4`). Upgrading the one behind is the fix.
 */
export class ServiceVersionMismatch extends Schema.TaggedError<ServiceVersionMismatch>()(
  'ServiceVersionMismatch',
  { cli: Schema.String, service: Schema.String }
) {
  override get message() {
    const upgrade = `pnpm add -g @magoz/ci@${this.service}`
    const cli = `this CLI (${this.cli})`
    const service = `merge-queue serve (${this.service})`

    return olderOf(this.cli, this.service) === 'cli'
      ? `${cli} is older than ${service} and cannot read its answer: ${upgrade}`
      : `${service} is older than ${cli} and answered what it cannot read: update it, or ${upgrade}`
  }
}

export type ClientError = ServiceRefused | ServiceUnreachable | ServiceVersionMismatch

/** A version's package part (`0.1.4` of `0.1.4+84e9fe8`). */
export const packagePart = (version: string) => version.split('+')[0] ?? version

/** Which of a CLI's and a service's package versions is older (numerically, part by part). */
export const olderOf = (cli: string, service: string): 'cli' | 'service' | 'neither' => {
  const parts = (version: string) => version.split('.').map(part => Number.parseInt(part, 10) || 0)
  const left = parts(cli)
  const right = parts(service)

  for (let at = 0; at < Math.max(left.length, right.length); at++) {
    const difference = (left[at] ?? 0) - (right[at] ?? 0)

    if (difference !== 0) return difference < 0 ? 'cli' : 'service'
  }

  return 'neither'
}

export type MergeQueueClientOperations = {
  readonly status: Effect.Effect<Status, ClientError>
  readonly merge: (body: MergeBody) => Effect.Effect<StatusEntry, ClientError>
  readonly entry: (id: string) => Effect.Effect<StatusEntry, ClientError>
  readonly log: (id: string) => Effect.Effect<ReadonlyArray<string>, ClientError>
  readonly cancel: (id: string) => Effect.Effect<StatusEntry, ClientError>
  readonly move: (body: MoveBody) => Effect.Effect<StatusQueue, ClientError>
  readonly parity: (id: string) => Effect.Effect<ParityReport, ClientError>
}

/**
 * `merge-queue serve`'s API as the CLI calls it, on loopback: reads as anyone on the machine;
 * writes with the bearer token (`~/.config/merge-queue/token`, read when a write is made: a read
 * needs none).
 */
export class MergeQueueClient extends Context.Service<
  MergeQueueClient,
  MergeQueueClientOperations
>()('@merge-queue/MergeQueueClient') {}

export type ClientSettings = {
  readonly port: number
  /** The config file the port was read from, named when the service does not answer. */
  readonly configFile: string
  /** The token, read on a write's demand; its failure is the write's. */
  readonly token: Effect.Effect<Redacted.Redacted<string>, ClientError>
  /**
   * This CLI's package version (`0.1.4`): an answer it cannot read from a service of another
   * release is said as that (`ServiceVersionMismatch`), not as a service that did not answer.
   */
  readonly version: string
}

/** The client over `HttpClient` (the process entry gives the transport). */
export const makeMergeQueueClient = (settings: ClientSettings) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const base = `http://127.0.0.1:${settings.port}`

    const unreachable = (message: string) =>
      new ServiceUnreachable({
        message: [
          `merge-queue serve on 127.0.0.1:${settings.port} did not answer (${message}): start it`,
          `(merge-queue serve), or check the port in ${settings.configFile}`
        ].join(' ')
      })

    /**
     * An answer this CLI could not read (a success's body, or a refusal's error): from a service of
     * another release (its health says), the mismatch; else an unreadable answer.
     */
    const unreadable = (message: string): Effect.Effect<never, ClientError> =>
      http.execute(HttpClientRequest.get(`${base}/api/health`)).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
        Effect.option,
        Effect.flatMap((health): Effect.Effect<never, ClientError> => {
          const service = Option.getOrUndefined(
            Option.map(health, found => packagePart(found.version))
          )

          const cli = packagePart(settings.version)

          return service !== undefined && service !== cli
            ? Effect.fail(new ServiceVersionMismatch({ cli, service }))
            : Effect.fail(unreachable(`an unreadable answer: ${message}`))
        })
      )

    /** A request's answer decoded as `schema`; a refusal decoded as the API's error. */
    const send = <S extends Schema.Top & { readonly DecodingServices: never }>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S
    ): Effect.Effect<S['Type'], ClientError> =>
      http.execute(request).pipe(
        Effect.mapError(error => unreachable(error.message)),
        Effect.flatMap(response =>
          response.status >= 200 && response.status < 300
            ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(
                Effect.catch(error => unreadable(error.message))
              )
            : HttpClientResponse.schemaBodyJson(ApiError)(response).pipe(
                Effect.catch(() => unreadable(`answered ${response.status}`)),
                Effect.flatMap(body =>
                  Effect.fail(
                    new ServiceRefused({
                      status: response.status,
                      reason: body.error,
                      detail: body.detail
                    })
                  )
                )
              )
        )
      )

    const get = <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      schema: S
    ) => send(HttpClientRequest.get(`${base}${path}`), schema)

    const post = <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      body: Schema.Json,
      schema: S
    ) =>
      settings.token.pipe(
        Effect.flatMap(token =>
          send(
            HttpClientRequest.post(`${base}${path}`).pipe(
              HttpClientRequest.bearerToken(token),
              HttpClientRequest.bodyJsonUnsafe(body)
            ),
            schema
          )
        )
      )

    const entryPath = (id: string) => `/api/merges/${encodeURIComponent(id)}`

    const operations: MergeQueueClientOperations = {
      status: get('/api/status', Status),
      merge: body => post('/api/merges', body, StatusEntry),
      entry: id => get(entryPath(id), StatusEntry),
      log: id => get(`${entryPath(id)}/log`, EntryLog).pipe(Effect.map(body => body.lines)),
      cancel: id => post(`${entryPath(id)}/cancel`, {}, StatusEntry),
      move: body => post('/api/queues/move', body, StatusQueue),
      parity: id => post(`${entryPath(id)}/parity`, {}, ParityReport)
    }

    return operations
  })

/** The client as a layer. */
export const mergeQueueClientLayer = (settings: ClientSettings) =>
  Layer.effect(MergeQueueClient)(makeMergeQueueClient(settings))
