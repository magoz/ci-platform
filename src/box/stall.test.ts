import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { Context, Duration, Effect, Layer, Option, Ref, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import type { GateRequest } from '../gate/request.ts'
import { RepoName, Sha } from '../github/types.ts'
import { MergeQueues, mergeQueuesLayer } from '../queue/queues.ts'
import { fakeGates } from '../queue/testing/fake-gates.ts'
import { makeMemoryStore, Store } from '../store/store.ts'
import { parseListenerQueue } from './listener.ts'
import type { ListenerQueueFile } from './listener.ts'
import { checkStalls } from './stall.ts'
import { BoxStatus } from './summary.ts'

const oo = RepoName.make('acme/web')

const request: GateRequest = {
  repo: oo,
  pr: 865,
  head: Sha.make('a'.repeat(40)),
  review: 'opus: passed',
  dry: false,
  ciChangesReviewed: false,
  watchDeploy: false
}

/** The listener's queue written at `at` (unix s), the fixture's runs and none of this gate's. */
const listening = (
  at: number,
  overrides: Partial<ListenerQueueFile> = {}
): Option.Option<ListenerQueueFile> =>
  Option.map(
    parseListenerQueue(
      Option.some(readFileSync(new URL('./testing/listener-queue.json', import.meta.url), 'utf8'))
    ),
    found => ({ ...found, at, ...overrides })
  )

/** The queues over memory, a box status whose listener queue `listener` holds, built in `scope`. */
const start = (listener: Ref.Ref<Option.Option<ListenerQueueFile>>, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const store = yield* makeMemoryStore
    const gates = yield* fakeGates

    const queues = mergeQueuesLayer({ repos: [oo], keepEnded: Duration.days(1) }).pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(Store)(store), gates.layer))
    )

    const box = Layer.succeed(BoxStatus)({
      summary: () => Effect.succeedNone,
      latest: () => Effect.succeedNone,
      tmEntries: Effect.succeed([]),
      listenerQueue: Ref.get(listener),
      gateStages: () => Effect.undefined
    })

    const built = yield* Layer.build(Layer.mergeAll(queues, box)).pipe(Scope.provide(scope))

    return { gates, context: built, queues: Context.get(built, MergeQueues) }
  })

describe('the stall watch', () => {
  it.effect(
    'says once, in the entry’s log and history, a gate run the running listener never listed',
    () =>
      Effect.gen(function* () {
        const dispatchedAt = 1_796_800_000_000

        yield* TestClock.setTime(dispatchedAt)

        const listener = yield* Ref.make(listening(dispatchedAt / 1000 + 30))
        const { gates, context, queues } = yield* start(listener, yield* Effect.scope)
        const said = yield* Ref.make<ReadonlySet<string>>(new Set())
        const check = checkStalls(said).pipe(Effect.provide(context))
        const entry = yield* queues.enqueue(request, 'normal')
        const started = yield* gates.nextStarted

        yield* started.journal.stage('gate')
        yield* started.journal.record({
          dispatchedAt,
          gateRun: 48_379_123_023,
          gatePool: 'listener'
        })

        // Five minutes on, its queue leaving it out: not seen yet, nothing said.
        yield* TestClock.adjust(Duration.minutes(5))
        yield* Ref.set(listener, listening(dispatchedAt / 1000 + 300))

        expect(yield* check).toEqual([])

        // Eleven minutes on: stalled, said once.
        yield* TestClock.adjust(Duration.minutes(6))
        yield* Ref.set(listener, listening(dispatchedAt / 1000 + 660))

        expect(yield* check).toEqual([48_379_123_023])
        expect(yield* check).toEqual([])

        const lines = yield* queues.log(entry.id)

        expect(lines.filter(line => line.includes('STALLED'))).toHaveLength(1)
        expect(lines.at(-1)).toContain(
          `gate run 48379123023 STALLED: not admitted 11 min after its dispatch`
        )
        expect(lines.at(-1)).toContain('GitHub never handed its jobs to the scale sets')
        expect(lines.at(-1)).toContain(`merge-queue cancel ${entry.id} and queue it again`)

        const history = (yield* queues.state).entries.get(entry.id)?.history ?? []

        expect(history.at(-1)?.what).toMatch(/^gate run 48379123023 STALLED/u)

        // The listener stopping, then running again: the same run stalls again, not said again.
        yield* Ref.set(listener, listening(dispatchedAt / 1000 + 500))

        expect(yield* check).toEqual([])

        yield* Ref.set(listener, listening(dispatchedAt / 1000 + 660))

        expect(yield* check).toEqual([])

        // Another gate run of the entry (dispatched again): said once more.
        yield* started.journal.record({ gateRun: 48_400_000_000 })

        expect(yield* check).toEqual([48_400_000_000])
        expect(yield* check).toEqual([])
        expect((yield* queues.log(entry.id)).filter(line => line.includes('STALLED'))).toHaveLength(
          2
        )
      })
  )

  it.effect('never says a gate run whose jobs are all on GitHub’s runners stalled', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000

      yield* TestClock.setTime(dispatchedAt)

      const listener = yield* Ref.make(listening(dispatchedAt / 1000 + 30))
      const { gates, context, queues } = yield* start(listener, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      // Its jobs read, none a machine job: no pool recorded.
      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_222 })
      yield* TestClock.adjust(Duration.minutes(25))
      yield* Ref.set(listener, listening(dispatchedAt / 1000 + 1500))

      expect(yield* check).toEqual([])
      expect((yield* queues.log(entry.id)).some(line => line.includes('STALLED'))).toBe(false)
    })
  )

  it.effect('says a stall the listener causes (stopped) as such: no cancel, its journal', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000

      yield* TestClock.setTime(dispatchedAt)

      // It stopped writing its queue two minutes before the dispatch (killed, no token): its last
      // queue's runs count for nothing (stale).
      const listener = yield* Ref.make(listening(dispatchedAt / 1000 - 120))
      const { gates, context, queues } = yield* start(listener, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_001, gatePool: 'listener' })
      yield* TestClock.adjust(Duration.minutes(11))

      // Its run is in the stopped listener's last queue (admitted there): no evidence, stalled.
      expect(yield* check).toEqual([48_500_000_001])

      const line = (yield* queues.log(entry.id)).at(-1) ?? ''

      expect(line).toContain('the listener is not running')
      expect(line).toContain('journalctl --user -u box-listener')
      expect(line).not.toContain('merge-queue cancel')
    })
  )

  it.effect('says a stall of a repository the listener left out: its why, no cancel', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000
      const why = 'scale set web-gate: not found (404)'

      yield* TestClock.setTime(dispatchedAt)

      // The listener runs (written at each look) and left web out.
      const leaving = (at: number) =>
        listening(at, { repos: [], skipped: [{ repo: 'acme/web', why }] })

      const listener = yield* Ref.make(leaving(dispatchedAt / 1000 + 30))
      const { gates, context, queues } = yield* start(listener, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_099, gatePool: 'listener' })
      yield* TestClock.adjust(Duration.minutes(11))
      yield* Ref.set(listener, leaving(dispatchedAt / 1000 + 660))

      expect(yield* check).toEqual([48_500_000_099])

      const line = (yield* queues.log(entry.id)).at(-1) ?? ''

      expect(line).toContain(`the listener left acme/web out: ${why}`)
      expect(line).toContain('journalctl --user -u box-listener')
      expect(line).not.toContain('merge-queue cancel')
    })
  )

  it.effect('says a gate of a repository the listener does not serve: add it, no GitHub', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000

      yield* TestClock.setTime(dispatchedAt)

      // The listener runs, its repositories without web (not in CI_LISTENER_REPOS).
      const others = (at: number) => listening(at, { repos: ['acme/catalog'] })
      const listener = yield* Ref.make(others(dispatchedAt / 1000 + 30))
      const { gates, context, queues } = yield* start(listener, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_111, gatePool: 'listener' })
      yield* TestClock.adjust(Duration.minutes(11))
      yield* Ref.set(listener, others(dispatchedAt / 1000 + 660))

      expect(yield* check).toEqual([48_500_000_111])

      const line = (yield* queues.log(entry.id)).at(-1) ?? ''

      expect(line).toContain('the listener does not serve acme/web (not in CI_LISTENER_REPOS)')
      expect(line).toContain('ci repo add acme/web, ci runner upgrade, then merge-queue cancel')
      expect(line).not.toContain('check the run on GitHub')
    })
  )
})
