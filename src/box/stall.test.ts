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
import type { MinterHeartbeat, MinterQueueFile } from './queue.ts'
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

/** The minter's files now: its last poll at `at` (unix s) listing nothing, slots waiting. */
const minterFiles = (at: number, waitingSlots = 16) => ({
  file: Option.some<MinterQueueFile>({
    version: 1,
    at,
    order: ['urgent', 'release', 'other'],
    admitted: [],
    waiting: [],
    skipped: []
  }),
  heartbeat: Option.some<MinterHeartbeat>({ at, waiting_slots: waitingSlots }),
  listener: Option.none<ListenerQueueFile>(),
  minterSlots: Option.none<number>()
})

/** The queues over memory, a box status whose minter files `files` holds, built in `scope`. */
const start = (files: Ref.Ref<ReturnType<typeof minterFiles>>, scope: Scope.Scope) =>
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
      minterQueue: Ref.get(files),
      gateStages: () => Effect.undefined
    })

    const built = yield* Layer.build(Layer.mergeAll(queues, box)).pipe(Scope.provide(scope))

    return { gates, context: built, queues: Context.get(built, MergeQueues) }
  })

describe('the stall watch', () => {
  it.effect(
    'says once, in the entry’s log and history, a gate run the polling minter left out 10 min',
    () =>
      Effect.gen(function* () {
        const dispatchedAt = 1_796_800_000_000

        yield* TestClock.setTime(dispatchedAt)

        const files = yield* Ref.make(minterFiles(dispatchedAt / 1000 + 30))
        const { gates, context, queues } = yield* start(files, yield* Effect.scope)
        const said = yield* Ref.make<ReadonlySet<string>>(new Set())
        const check = checkStalls(said).pipe(Effect.provide(context))
        const entry = yield* queues.enqueue(request, 'normal')
        const started = yield* gates.nextStarted

        yield* started.journal.stage('gate')
        yield* started.journal.record({ dispatchedAt, gateRun: 48_379_123_023 })

        // Five minutes on, the polls leaving it out: not seen yet, nothing said.
        yield* TestClock.adjust(Duration.minutes(5))
        yield* Ref.set(files, minterFiles(dispatchedAt / 1000 + 300))

        expect(yield* check).toEqual([])

        // Eleven minutes on: stalled, said once.
        yield* TestClock.adjust(Duration.minutes(6))
        yield* Ref.set(files, minterFiles(dispatchedAt / 1000 + 660))

        expect(yield* check).toEqual([48_379_123_023])
        expect(yield* check).toEqual([])

        const lines = yield* queues.log(entry.id)

        expect(lines.filter(line => line.includes('STALLED'))).toHaveLength(1)
        expect(lines.at(-1)).toContain(
          `gate run 48379123023 STALLED: not admitted 11 min after its dispatch`
        )
        expect(lines.at(-1)).toContain(`merge-queue cancel ${entry.id}, then queue it again`)

        const history = (yield* queues.state).entries.get(entry.id)?.history ?? []

        expect(history.at(-1)?.what).toMatch(/^gate run 48379123023 STALLED/u)

        // The box full (no slot waiting: no poll runs): not a stall, nothing said either.
        const quiet = yield* Ref.make<ReadonlySet<string>>(new Set())

        yield* Ref.set(files, minterFiles(dispatchedAt / 1000 + 660, 0))

        expect(yield* checkStalls(quiet).pipe(Effect.provide(context))).toEqual([])

        // The minter turning busy, then polling again: the same run stalls again, not said again.
        expect(yield* check).toEqual([])

        yield* Ref.set(files, minterFiles(dispatchedAt / 1000 + 720))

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

  it.effect('says a stall the listener causes (stopped) as such: no cancel, its journal', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000

      yield* TestClock.setTime(dispatchedAt)

      // web's runs on the listener; it stopped writing its queue two minutes before the dispatch
      // (killed, no token): its last queue's runs count for nothing (stale), its `repos` still
      // say it serves web (under an hour), and the minter, busy, never polls.
      const stopped = Option.map(
        parseListenerQueue(
          Option.some(
            readFileSync(new URL('./testing/listener-queue.json', import.meta.url), 'utf8')
          )
        ),
        found => ({ ...found, at: dispatchedAt / 1000 - 120 })
      )

      const files = yield* Ref.make({
        ...minterFiles(dispatchedAt / 1000 + 30, 0),
        listener: stopped
      })

      const { gates, context, queues } = yield* start(files, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_001, gatePool: 'listener' })
      yield* TestClock.adjust(Duration.minutes(11))
      yield* Ref.set(files, { ...minterFiles(dispatchedAt / 1000 + 660, 0), listener: stopped })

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

      // The listener runs (written at each look) and left web out; the minter polls, a slot free:
      // the listener's stall all the same (its runs ask for sets no runner serves).
      const leaving = (at: number): Option.Option<ListenerQueueFile> =>
        Option.map(
          parseListenerQueue(
            Option.some(
              readFileSync(new URL('./testing/listener-queue.json', import.meta.url), 'utf8')
            )
          ),
          found => ({ ...found, at, repos: [], skipped: [{ repo: 'acme/web', why }] })
        )

      const files = yield* Ref.make({
        ...minterFiles(dispatchedAt / 1000 + 30),
        listener: leaving(dispatchedAt / 1000 + 30)
      })

      const { gates, context, queues } = yield* start(files, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_099, gatePool: 'listener' })
      yield* TestClock.adjust(Duration.minutes(11))

      yield* Ref.set(files, {
        ...minterFiles(dispatchedAt / 1000 + 660),
        listener: leaving(dispatchedAt / 1000 + 660)
      })

      expect(yield* check).toEqual([48_500_000_099])

      const line = (yield* queues.log(entry.id)).at(-1) ?? ''

      expect(line).toContain(`the listener left acme/web out: ${why}`)
      expect(line).toContain('journalctl --user -u box-listener')
      expect(line).not.toContain('merge-queue cancel')
    })
  )

  it.effect('says a gate on the minter’s labels while the minter has no slots: set BOX_POOL', () =>
    Effect.gen(function* () {
      const dispatchedAt = 1_796_800_000_000

      yield* TestClock.setTime(dispatchedAt)

      const files = yield* Ref.make({
        ...minterFiles(dispatchedAt / 1000 + 30, 0),
        minterSlots: Option.some(0)
      })

      const { gates, context, queues } = yield* start(files, yield* Effect.scope)
      const said = yield* Ref.make<ReadonlySet<string>>(new Set())
      const check = checkStalls(said).pipe(Effect.provide(context))
      const entry = yield* queues.enqueue(request, 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.stage('gate')
      yield* started.journal.record({ dispatchedAt, gateRun: 48_500_000_111, gatePool: 'minter' })
      yield* TestClock.adjust(Duration.minutes(11))
      yield* Ref.set(files, {
        ...minterFiles(dispatchedAt / 1000 + 660, 0),
        minterSlots: Option.some(0)
      })

      expect(yield* check).toEqual([48_500_000_111])

      const line = (yield* queues.log(entry.id)).at(-1) ?? ''

      expect(line).toContain("the minter's labels and the minter has no slots")
      expect(line).toContain('BOX_POOL to listener, then merge-queue cancel')
    })
  )
})
