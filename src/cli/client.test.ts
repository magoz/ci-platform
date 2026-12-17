import { assert, describe, expect, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber, Layer, Option, Predicate, Redacted, Ref } from 'effect'
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpRouter,
  HttpServer
} from 'effect/http'
import { BoxStatus } from '../box/summary.ts'
import { merged, Verification } from '../gate/model.ts'
import { GitHubTransport } from '../github/transport.ts'
import { RepoName, Sha } from '../github/types.ts'
import { defaultKeepEnded, mergeQueuesLayer } from '../queue/queues.ts'
import { fakeGates } from '../queue/testing/fake-gates.ts'
import { routes } from '../server/routes.ts'
import { StoreMemory } from '../store/store.ts'
import {
  MergeQueueClient,
  ServiceRefused,
  ServiceUnreachable,
  ServiceVersionMismatch,
  makeMergeQueueClient,
  olderOf,
  packagePart
} from './client.ts'
import { waitFor } from './client-commands.ts'
import { exitCodeOf, formatStatus } from './format.ts'
import { fakeGitHub } from '../github/testing/fake-github.ts'

const repos = [RepoName.make('acme/web')]

const port = 8321

const token = 'c'.repeat(64)

const head = Sha.make('a'.repeat(40))

const landed = merged.make({
  sha: Sha.make('5'.repeat(40)),
  gateRun: 1,
  verification: Verification.cases.Verified.make({})
})

/**
 * The service in this process (memory state, scripted gates that end when the test says) and a
 * client to it whose requests go in as a browser's would, with their Host; released with the scope.
 */
const service = (given: Effect.Effect<Redacted.Redacted<string>, ServiceUnreachable>) =>
  Effect.gen(function* () {
    const gates = yield* fakeGates

    const queues = mergeQueuesLayer({ repos, keepEnded: defaultKeepEnded }).pipe(
      Layer.provide(Layer.mergeAll(StoreMemory, gates.layer))
    )

    const services = Layer.mergeAll(
      queues,
      Layer.succeed(GitHubTransport)({
        request: () => Effect.die('no GitHub here'),
        usage: Effect.succeed({
          used: 0,
          budget: 1500,
          remaining: Option.none(),
          blockedUntil: Option.none()
        })
      }),
      Layer.succeed(BoxStatus)({
        summary: () => Effect.succeedNone,
        latest: () => Effect.succeedNone,
        tmEntries: Effect.succeed([]),
        listenerQueue: Effect.succeedNone,
        gateStages: () => Effect.undefined
      }),
      (yield* fakeGitHub()).layer
    )

    const info = {
      version: '1.0.0+test',
      nonce: undefined,
      repos,
      port,
      token: Redacted.make(token)
    }

    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routes(info).pipe(Layer.provide(HttpServer.layerServices), Layer.provideMerge(services)),
          { disableLogger: true }
        )
      ),
      handler => Effect.promise(() => handler.dispose())
    )

    // While `down`, nothing answers (the service restarting).
    const down = yield* Ref.make(false)
    // Done once a request found nothing answering.
    const refused = yield* Deferred.make<void>()

    const http = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        if (yield* Ref.get(down)) {
          yield* Deferred.succeed(refused, undefined)

          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: 'restarting' })
          })
        }
      }).pipe(
        Effect.andThen(
          Effect.promise(() => {
            const body = Predicate.isTagged(request.body, 'Uint8Array')
              ? new TextDecoder().decode(request.body.body)
              : undefined

            const init: RequestInit = {
              method: request.method,
              headers: { ...request.headers, host: url.host },
              body
            }

            return web.handler(new Request(url.toString(), init))
          })
        ),
        Effect.map(response => HttpClientResponse.fromWeb(request, response))
      )
    )

    const client = yield* makeMergeQueueClient({
      port,
      configFile: 'config.json',
      token: given,
      version: '1.0.0'
    }).pipe(Effect.provideService(HttpClient.HttpClient, http))

    return {
      client,
      gates,
      setDown: (value: boolean) => Ref.set(down, value),
      refused: Deferred.await(refused)
    }
  })

describe('the CLI client', () => {
  it.live('queues a merge and follows it to its end: exit 0 once merged', () =>
    Effect.gen(function* () {
      const { client, gates } = yield* service(Effect.succeed(Redacted.make(token)))
      const entry = yield* client.merge({ repo: 'web', pr: 7, head, review: 'opus: passed' })

      expect(entry).toMatchObject({ pr: 7, state: 'waiting' })

      yield* gates.nextStarted
      yield* gates.finish(
        7,
        merged.make({
          sha: Sha.make('5'.repeat(40)),
          gateRun: 1,
          verification: Verification.cases.Verified.make({})
        })
      )

      const settled = yield* waitFor(entry.id, Duration.millis(10)).pipe(
        Effect.provideService(MergeQueueClient, client)
      )

      expect(settled).toMatchObject({ state: 'ended', outcome: 'passed' })
      expect(exitCodeOf(settled)).toBe(0)
      expect((yield* client.log(entry.id)).some(line => line.includes('queued #7'))).toBe(true)

      const again = yield* client.merge({ repo: 'web', pr: 8, head, review: 'opus: passed' })

      yield* gates.nextStarted

      const refused = yield* client
        .merge({ repo: 'web', pr: 8, head, review: 'x' })
        .pipe(Effect.flip)

      assert(refused instanceof ServiceRefused, 'the service refused it')
      expect(refused).toMatchObject({ status: 409, reason: 'ALREADY_QUEUED' })

      const cancelled = yield* client.cancel(again.id)

      expect(exitCodeOf(cancelled)).toBe(1)
      expect(formatStatus(yield* client.status)[0]).toBe(
        'merge-queue 1.0.0+test; GitHub 0/1500 this hour'
      )

      const notDry = yield* client.parity(entry.id).pipe(Effect.flip)

      expect(notDry).toMatchObject({ status: 409, reason: 'NOT_DRY' })
    })
  )

  it.live('waits out a service that stops answering (a restart), then follows the entry on', () =>
    Effect.gen(function* () {
      const { client, gates, setDown, refused } = yield* service(
        Effect.succeed(Redacted.make(token))
      )

      const entry = yield* client.merge({ repo: 'web', pr: 9, head, review: 'opus: passed' })

      yield* gates.nextStarted
      yield* setDown(true)

      const waiting = yield* Effect.forkChild(
        waitFor(entry.id, Duration.millis(10), Duration.seconds(10)).pipe(
          Effect.provideService(MergeQueueClient, client)
        )
      )

      // It found the service down, and goes on waiting.
      yield* refused
      yield* gates.finish(9, landed)
      yield* setDown(false)

      expect(exitCodeOf(yield* Fiber.join(waiting))).toBe(0)

      // Down past its patience: it gives up, unreachable.
      yield* setDown(true)

      const gaveUp = yield* waitFor(entry.id, Duration.millis(10), Duration.millis(50)).pipe(
        Effect.provideService(MergeQueueClient, client),
        Effect.flip
      )

      expect(gaveUp).toBeInstanceOf(ServiceUnreachable)

      // An entry that is not there ends it at once.
      yield* setDown(false)

      const missing = yield* waitFor('nope', Duration.millis(10)).pipe(
        Effect.provideService(MergeQueueClient, client),
        Effect.flip
      )

      expect(missing).toMatchObject({ status: 404, reason: 'NOT_FOUND' })
    })
  )

  it.live('writes nothing without a token, and says so', () =>
    Effect.gen(function* () {
      const { client } = yield* service(
        Effect.fail(new ServiceUnreachable({ message: 'no API token: missing' }))
      )

      const refused = yield* client
        .merge({ repo: 'web', pr: 9, head, review: 'x' })
        .pipe(Effect.flip)

      expect(refused.message).toBe('no API token: missing')
      // Reads need none.
      expect((yield* client.status).queues.map(queue => queue.repo)).toEqual(['acme/web'])
    })
  )

  it.live('says the service is not running when nothing answers', () =>
    Effect.gen(function* () {
      const down = yield* makeMergeQueueClient({
        port: 1,
        configFile: '/home/x/.config/merge-queue/config.json',
        token: Effect.succeed(Redacted.make(token)),
        version: '1.0.0'
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request, url) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: `refused ${url.host}`
                })
              })
            )
          )
        )
      )

      const error = yield* down.status.pipe(Effect.flip)

      expect(error).toBeInstanceOf(ServiceUnreachable)
      expect(error.message).toMatch(
        /^merge-queue serve on 127\.0\.0\.1:1 did not answer .*: start it \(merge-queue serve\), or check the port in \/home\/x\/\.config\/merge-queue\/config\.json$/u
      )
    })
  )

  it.live(
    'says a CLI older than the service so, with the upgrade, when it cannot read an answer',
    () =>
      Effect.gen(function* () {
        // A service whose status this CLI cannot read (a newer one's wire), and its health.
        const answering = (version: string) =>
          HttpClient.make((request, url) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                url.pathname === '/api/health'
                  ? Response.json({ ok: true, version })
                  : Response.json({ version, queues: 'not a list' })
              )
            )
          )

        const client = (cli: string, service: string) =>
          makeMergeQueueClient({
            port: 8321,
            configFile: 'config.json',
            token: Effect.succeed(Redacted.make(token)),
            version: cli
          }).pipe(Effect.provideService(HttpClient.HttpClient, answering(service)))

        const older = yield* (yield* client('0.1.2', '0.1.4+84e9fe8')).status.pipe(Effect.flip)

        expect(older).toBeInstanceOf(ServiceVersionMismatch)
        expect(older.message).toBe(
          'this CLI (0.1.2) is older than merge-queue serve (0.1.4) and cannot read its answer: ' +
            'pnpm add -g @magoz/ci@0.1.4'
        )

        const newer = yield* (yield* client('0.1.10', '0.1.9+abc')).status.pipe(Effect.flip)

        expect(newer.message).toMatch(/^merge-queue serve \(0\.1\.9\) is older than this CLI/u)

        // A refusal whose error this CLI cannot read (a newer reason): the mismatch too.
        const refusing = HttpClient.make((request, url) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              url.pathname === '/api/health'
                ? Response.json({ ok: true, version: '0.1.5+abc' })
                : Response.json({ error: 'A_NEWER_REASON', detail: 'no' }, { status: 409 })
            )
          )
        )

        const refused = yield* (yield* makeMergeQueueClient({
          port: 8321,
          configFile: 'config.json',
          token: Effect.succeed(Redacted.make(token)),
          version: '0.1.4'
        }).pipe(Effect.provideService(HttpClient.HttpClient, refusing)))
          .merge({
            repo: 'web',
            pr: 1,
            head,
            review: 'ok'
          })
          .pipe(Effect.flip)

        expect(refused).toBeInstanceOf(ServiceVersionMismatch)
        expect(refused.message).toContain('pnpm add -g @magoz/ci@0.1.5')

        // The same release: an unreadable answer is the service's fault, said as before.
        const same = yield* (yield* client('0.1.4', '0.1.4+84e9fe8')).status.pipe(Effect.flip)

        expect(same).toBeInstanceOf(ServiceUnreachable)
        expect(same.message).toContain('an unreadable answer')
      })
  )
})

describe('olderOf', () => {
  it('compares package versions part by part, numerically', () => {
    expect(olderOf('0.1.2', '0.1.4')).toBe('cli')
    expect(olderOf('0.1.10', '0.1.9')).toBe('service')
    expect(olderOf('0.1.4', '0.1.4')).toBe('neither')
    expect(packagePart('0.1.4+84e9fe8')).toBe('0.1.4')
  })
})
