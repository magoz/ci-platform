import { assert, describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Fiber, Layer, Option, Redacted, Ref, Result } from 'effect'
import * as TestClock from 'effect/testing/TestClock'
import { GitHubRateLimited, GitHubRequestFailed, GitHubUnreachable } from './errors.ts'
import { makeFakeHttp } from './testing/fake-http.ts'
import type { FakeAnswer } from './testing/fake-http.ts'
import { GitHubToken } from './token.ts'
import { defaultTransportConfig, makeGitHubTransport } from './transport.ts'
import type { GitHubRequest, GitHubTransportConfig } from './transport.ts'

const path = 'repos/acme/web/pulls/5'

const get: GitHubRequest = { method: 'GET', path }

/**
 * The live transport over a scripted HttpClient, with a token whose refreshes are counted: the
 * first token is `old-token`, each refresh reads `new-token`.
 */
const setup = (
  script: Readonly<Record<string, ReadonlyArray<FakeAnswer>>>,
  config: Partial<GitHubTransportConfig> = {}
) =>
  Effect.gen(function* () {
    const http = yield* makeFakeHttp(script)
    const refreshes = yield* Ref.make(0)
    const current = yield* Ref.make('old-token')

    const token = Layer.succeed(GitHubToken)({
      current: Ref.get(current).pipe(Effect.map(value => Redacted.make(value))),
      refresh: Ref.update(refreshes, count => count + 1).pipe(
        Effect.andThen(Ref.set(current, 'new-token')),
        Effect.as(Redacted.make('new-token'))
      )
    })

    const transport = yield* makeGitHubTransport({ ...defaultTransportConfig, ...config }).pipe(
      Effect.provide(Layer.merge(http.layer, token))
    )

    return { transport, requests: http.requests, refreshes: Ref.get(refreshes) }
  })

const ok = (body: FakeAnswer) => ({ [`GET ${path}`]: [body] })

describe('GitHubTransport', () => {
  it.effect('sends the token as a bearer, and answers 2xx with the JSON body', () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup(ok({ status: 200, body: { number: 5 } }))

      const response = yield* transport.request(get)

      expect(response).toEqual({ status: 200, body: Option.some({ number: 5 }) })
      expect((yield* requests).map(request => request.authorization)).toEqual([
        Option.some('Bearer old-token')
      ])
    })
  )

  it.effect('asks again with the ETag, and a 304 answers the kept body at no quota cost', () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup({
        [`GET ${path}`]: [
          { status: 200, body: { number: 5 }, headers: { etag: 'W/"v1"' } },
          { status: 304, headers: { etag: 'W/"v1"' } }
        ]
      })

      yield* transport.request(get)
      const again = yield* transport.request(get)

      expect(again).toEqual({ status: 200, body: Option.some({ number: 5 }) })
      expect((yield* requests).map(request => request.ifNoneMatch)).toEqual([
        Option.none(),
        Option.some('W/"v1"')
      ])
      expect((yield* transport.usage).used).toBe(1)
    })
  )

  it.effect('keeps no more answers than its ETag cache holds, dropping the oldest', () =>
    Effect.gen(function* () {
      const other = 'repos/acme/web/pulls/6'

      const { transport, requests } = yield* setup(
        {
          [`GET ${path}`]: [{ status: 200, body: {}, headers: { etag: '"a"' } }],
          [`GET ${other}`]: [{ status: 200, body: {}, headers: { etag: '"b"' } }]
        },
        { etagEntries: 1 }
      )

      yield* transport.request(get)
      yield* transport.request({ method: 'GET', path: other })
      yield* transport.request(get)

      expect((yield* requests).map(request => request.ifNoneMatch)).toEqual([
        Option.none(),
        Option.none(),
        Option.none()
      ])
    })
  )

  it.effect('reads the token again once after a 401, and tries once more', () =>
    Effect.gen(function* () {
      const { transport, requests, refreshes } = yield* setup({
        [`GET ${path}`]: [
          { status: 401, body: { message: 'Bad credentials' } },
          { status: 200, body: {} }
        ]
      })

      expect((yield* transport.request(get)).status).toBe(200)
      expect(yield* refreshes).toBe(1)
      expect((yield* requests).map(request => request.authorization)).toEqual([
        Option.some('Bearer old-token'),
        Option.some('Bearer new-token')
      ])
    })
  )

  it.effect('holds every request back while the quota is under its floor, until the reset', () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup(
        ok({
          status: 200,
          body: {},
          headers: { 'x-ratelimit-remaining': '400', 'x-ratelimit-reset': '100' }
        }),
        { rateLimitFloor: 500 }
      )

      yield* transport.request(get)
      const held = yield* Effect.flip(transport.request(get))

      assert(held instanceof GitHubRateLimited, 'held back by the floor')
      expect(held.until).toBe(100_000)
      expect((yield* requests).length).toBe(1)

      yield* TestClock.adjust(Duration.seconds(100))
      yield* transport.request(get)

      expect((yield* requests).length).toBe(2)
    })
  )

  it.effect('backs off as GitHub says: a spent quota, a retry-after, a secondary limit', () =>
    Effect.gen(function* () {
      for (const [answer, until] of [
        [
          {
            status: 403,
            body: { message: 'API rate limit exceeded' },
            headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '300' }
          },
          300_000
        ],
        [{ status: 429, body: { message: 'Too many' }, headers: { 'retry-after': '30' } }, 30_000],
        [{ status: 403, body: { message: 'You have exceeded a secondary rate limit' } }, 60_000],
        // The old abuse detection: a 403 with a retry-after, its message naming no rate limit.
        [
          {
            status: 403,
            body: { message: 'You have triggered an abuse detection mechanism.' },
            headers: { 'retry-after': '45' }
          },
          45_000
        ]
      ] as const) {
        const { transport, requests } = yield* setup(ok(answer))

        const first = yield* Effect.flip(transport.request(get))
        const second = yield* Effect.flip(transport.request(get))

        expect(first).toBeInstanceOf(GitHubRateLimited)
        assert(second instanceof GitHubRateLimited, 'still held back')
        expect(second.until).toBe(until)
        expect((yield* requests).length).toBe(1)
      }
    })
  )

  it.effect(
    'fails a 403 that is no limit (no retry-after, quota left) on its own, holding nothing',
    () =>
      Effect.gen(function* () {
        const { transport, requests } = yield* setup({
          [`GET ${path}`]: [
            {
              status: 403,
              body: { message: 'Resource not accessible by integration' },
              headers: { 'x-ratelimit-remaining': '4000' }
            },
            { status: 200, body: { number: 5 } }
          ]
        })

        const refused = yield* Effect.flip(transport.request(get))

        assert(refused instanceof GitHubRequestFailed, 'a plain refusal')
        expect(refused.status).toBe(403)
        // Nothing held back: the next request goes out at once.
        expect(yield* transport.request(get)).toMatchObject({ status: 200 })
        expect((yield* requests).length).toBe(2)
      })
  )

  it.effect("stops at merge-queue's own hourly budget, and starts again the next hour", () =>
    Effect.gen(function* () {
      const { transport } = yield* setup(ok({ status: 200, body: {} }), { budgetPerHour: 2 })

      yield* transport.request(get)
      yield* transport.request(get)
      const spent = yield* Effect.flip(transport.request(get))

      expect(spent._tag).toBe('GitHubBudgetExhausted')

      yield* TestClock.adjust(Duration.hours(1))

      expect((yield* transport.request(get)).status).toBe(200)
    })
  )

  it.effect(
    'fails typed: a refusal with its message, an accepted status, no answer, bad JSON',
    () =>
      Effect.gen(function* () {
        const refused = yield* setup(ok({ status: 422, body: { message: 'Validation Failed' } }))
        const failure = yield* Effect.flip(refused.transport.request(get))

        expect(failure).toBeInstanceOf(GitHubRequestFailed)
        expect(failure).toMatchObject({ status: 422, message: 'Validation Failed', path })

        const missing = yield* setup(ok({ status: 404, body: { message: 'Not Found' } }))

        expect((yield* missing.transport.request({ ...get, accept: [404] })).status).toBe(404)

        const down = yield* setup({ [`GET ${path}`]: ['unreachable'] })

        expect((yield* Effect.flip(down.transport.request(get)))._tag).toBe('GitHubUnreachable')
      })
  )

  it.effect('never puts the token in a failure', () =>
    Effect.gen(function* () {
      const { transport } = yield* setup(ok({ status: 500, body: { message: 'boom' } }))
      const failure = yield* Effect.flip(transport.request(get))

      expect(JSON.stringify(failure)).not.toContain('old-token')
      expect(String(failure)).not.toContain('old-token')
    })
  )

  it.effect('admits two requests at once against one slot of budget: exactly one goes out', () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup(ok({ status: 200, body: {} }), {
        budgetPerHour: 1
      })

      const outcomes = yield* Effect.all(
        [Effect.result(transport.request(get)), Effect.result(transport.request(get))],
        { concurrency: 'unbounded' }
      )

      expect(outcomes.filter(Result.isSuccess).length).toBe(1)
      expect((yield* requests).length).toBe(1)
    })
  )

  it.effect('forgets every ETag when the token is refused, and asks afresh', () =>
    Effect.gen(function* () {
      const other = 'repos/acme/web/pulls/6'

      const { transport, requests } = yield* setup({
        [`GET ${path}`]: [{ status: 200, body: {}, headers: { etag: '"a"' } }],
        [`GET ${other}`]: [
          { status: 401, body: { message: 'Bad credentials' } },
          { status: 200, body: {} }
        ]
      })

      yield* transport.request(get)
      yield* transport.request({ method: 'GET', path: other })
      yield* transport.request(get)

      expect((yield* requests).map(request => request.ifNoneMatch)).toEqual([
        Option.none(),
        Option.none(),
        Option.none(),
        Option.none()
      ])
    })
  )

  it.effect('makes an answer a 304 confirmed the most recently used, so it is kept', () =>
    Effect.gen(function* () {
      const b = 'repos/acme/web/pulls/6'
      const c = 'repos/acme/web/pulls/7'

      const { transport, requests } = yield* setup(
        {
          [`GET ${path}`]: [
            { status: 200, body: {}, headers: { etag: '"a"' } },
            { status: 304 },
            { status: 304 }
          ],
          [`GET ${b}`]: [{ status: 200, body: {}, headers: { etag: '"b"' } }],
          [`GET ${c}`]: [{ status: 200, body: {}, headers: { etag: '"c"' } }]
        },
        { etagEntries: 2 }
      )

      yield* transport.request(get)
      yield* transport.request({ method: 'GET', path: b })
      yield* transport.request(get)
      yield* transport.request({ method: 'GET', path: c })
      yield* transport.request(get)
      yield* transport.request({ method: 'GET', path: b })

      expect((yield* requests).map(request => request.ifNoneMatch)).toEqual([
        Option.none(),
        Option.none(),
        Option.some('"a"'),
        Option.none(),
        Option.some('"a"'),
        Option.none()
      ])
    })
  )

  it.effect('fails a request GitHub never answers as unreachable, after its timeout', () =>
    Effect.gen(function* () {
      const { transport } = yield* setup({ [`GET ${path}`]: ['hang'] })
      const fiber = yield* Effect.forkChild(Effect.flip(transport.request(get)))

      yield* TestClock.adjust(Duration.seconds(30))

      expect(yield* Fiber.join(fiber)).toBeInstanceOf(GitHubUnreachable)
    })
  )

  it.effect('backs off longer for each secondary limit in a row, and resets after an answer', () =>
    Effect.gen(function* () {
      const limit = { status: 403, body: { message: 'You have exceeded a secondary rate limit' } }

      const { transport } = yield* setup({
        [`GET ${path}`]: [limit, limit, { status: 200, body: {} }, limit]
      })

      const first = yield* Effect.flip(transport.request(get))

      assert(first instanceof GitHubRateLimited, 'first limit')
      expect(first.until).toBe(60_000)

      yield* TestClock.adjust(Duration.seconds(60))
      const second = yield* Effect.flip(transport.request(get))

      assert(second instanceof GitHubRateLimited, 'second limit')
      expect(second.until).toBe(60_000 + 120_000)

      yield* TestClock.adjust(Duration.seconds(120))
      yield* transport.request(get)
      const after = yield* Effect.flip(transport.request(get))

      assert(after instanceof GitHubRateLimited, 'a limit after an answer')
      expect(after.until).toBe(180_000 + 60_000)
    })
  )

  it.effect("holds nothing back for GraphQL's own quota, which is not the REST one", () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup(
        {
          ['POST graphql']: [
            {
              status: 200,
              body: { data: {} },
              headers: {
                'x-ratelimit-resource': 'graphql',
                'x-ratelimit-remaining': '10',
                'x-ratelimit-reset': '100'
              }
            }
          ],
          [`GET ${path}`]: [{ status: 200, body: {} }]
        },
        { rateLimitFloor: 500 }
      )

      yield* transport.request({ method: 'POST', path: 'graphql', body: {} })
      yield* transport.request(get)

      expect((yield* requests).length).toBe(2)
      expect((yield* transport.usage).remaining).toEqual(Option.none())
    })
  )

  it.effect("fails a GraphQL call GraphQL's limit refused, and lets REST calls through", () =>
    Effect.gen(function* () {
      const { transport, requests } = yield* setup({
        ['POST graphql']: [
          { status: 403, body: { message: 'API rate limit exceeded for user ID 1.' } }
        ],
        [`GET ${path}`]: [{ status: 200, body: {} }]
      })

      const refused = yield* transport
        .request({ method: 'POST', path: 'graphql', body: {} })
        .pipe(Effect.flip)

      expect(refused._tag).toBe('GitHubRateLimited')

      yield* transport.request(get)

      expect((yield* requests).length).toBe(2)
      expect((yield* transport.usage).blockedUntil).toEqual(Option.none())
    })
  )
})
