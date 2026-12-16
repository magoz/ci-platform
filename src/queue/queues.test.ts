import { assert, describe, expect, it } from '@effect/vitest'
import { Context, Duration, Effect, Exit, Fiber, Layer, Option, Scope, Stream } from 'effect'
import { failed, GateOutcome, merged, Verification } from '../gate/model.ts'
import type { GateRequest } from '../gate/request.ts'
import { RepoName, Sha } from '../github/types.ts'
import { makeMemoryStore, Store } from '../store/store.ts'
import type { StoreOperations } from '../store/store.ts'
import { DeployWatch, Entry, EntryState, entryKey, queueKey } from './entry.ts'
import { RepoQueue } from './order.ts'
import { mergeQueuesLayer, MergeQueues, QueueMove, QueueRefused } from './queues.ts'
import type { MergeQueuesOperations, QueuesState } from './queues.ts'
import { fakeGates } from './testing/fake-gates.ts'

const oo = RepoName.make('acme/web')

const notes = RepoName.make('acme/notes')

const sha = (digit: string) => Sha.make(digit.repeat(40))

const request = (pr: number, overrides: Partial<GateRequest> = {}): GateRequest => ({
  repo: oo,
  pr,
  head: sha('a'),
  review: 'opus: passed',
  dry: false,
  ciChangesReviewed: false,
  watchDeploy: false,
  ...overrides
})

const mergedAs = (pr: number) =>
  merged.make({
    sha: sha('5'),
    gateRun: 100 + pr,
    verification: Verification.cases.Verified.make({})
  })

type Gates = Effect.Success<typeof fakeGates>

/** The queues over `store` and `gates`, in `scope` (closing it stops them, as a restart does). */
const startQueues = (store: StoreOperations, gates: Gates, scope: Scope.Scope) =>
  Layer.build(
    mergeQueuesLayer({ repos: [oo, notes], keepEnded: Duration.days(14) }).pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(Store)(store), gates.layer))
    )
  ).pipe(Effect.map(Context.get(MergeQueues)), Scope.provide(scope))

/** A fresh store, fake gates and queues, for one test. */
const setup = Effect.gen(function* () {
  const store = yield* makeMemoryStore
  const gates = yield* fakeGates
  const queues = yield* startQueues(store, gates, yield* Effect.scope)

  return { store, gates, queues }
})

/** Waits (five seconds at most) for the queues' state to hold `holds`. */
const until = (queues: MergeQueuesOperations, holds: (state: QueuesState) => boolean) =>
  queues.changes.pipe(
    Stream.filter(holds),
    Stream.runHead,
    Effect.timeout(Duration.seconds(5)),
    Effect.flatMap(Effect.fromOption)
  )

const entry = (state: QueuesState, id: string) => {
  const found = state.entries.get(id)

  assert(found !== undefined, `entry ${id} is known`)

  return found
}

const ended = (id: string) => (state: QueuesState) =>
  EntryState.guards.Ended(state.entries.get(id)?.state ?? EntryState.cases.Waiting.make({}))

const waitingPrs = (state: QueuesState, repo: RepoName = oo) =>
  state.queues.get(repo)?.waiting.map(place => place.pr)

describe('MergeQueues', () => {
  it.live('runs one entry at a time per repository, first in first out, repositories at once', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* queues.enqueue(request(2), 'normal')
      yield* queues.enqueue(request(3, { repo: notes }), 'normal')

      const started = [(yield* gates.nextStarted).request.pr, (yield* gates.nextStarted).request.pr]

      expect(started.toSorted((left, right) => left - right)).toEqual([1, 3])

      yield* gates.finish(1, mergedAs(1))

      expect((yield* gates.nextStarted).request.pr).toBe(2)

      const state = yield* until(queues, ended(first.id))

      expect(EntryState.guards.Ended(entry(state, first.id).state)).toBe(true)
    })
  )

  it.live('puts an urgent entry ahead of the waiting ones, never interrupting the one gating', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup

      yield* queues.enqueue(request(1), 'normal')
      expect((yield* gates.nextStarted).request.pr).toBe(1)
      yield* queues.enqueue(request(2), 'normal')
      yield* queues.enqueue(request(3), 'normal')
      yield* queues.enqueue(request(4), 'urgent')

      expect(waitingPrs(yield* queues.state)).toEqual([4, 2, 3])

      yield* gates.finish(1, mergedAs(1))
      expect((yield* gates.nextStarted).request.pr).toBe(4)
      yield* gates.finish(4, mergedAs(4))
      expect((yield* gates.nextStarted).request.pr).toBe(2)
    })
  )

  it.live('refuses duplicates but creates and restores a queue for another owner', () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryStore
      const scope = yield* Scope.make()
      const queues = yield* startQueues(store, yield* fakeGates, scope)

      yield* queues.enqueue(request(1), 'normal')

      const again = yield* queues.enqueue(request(1), 'urgent').pipe(Effect.flip)

      const repo = RepoName.make('other/portable')
      const elsewhere = yield* queues.enqueue(request(2, { repo }), 'normal')

      expect(again).toBeInstanceOf(QueueRefused)
      expect(again).toMatchObject({ reason: 'ALREADY_QUEUED' })
      yield* Scope.close(scope, Exit.void)
      const resumed = yield* startQueues(store, yield* fakeGates, yield* Effect.scope)

      expect((yield* resumed.state).entries.get(elsewhere.id)?.request.repo).toBe(repo)
    })
  )

  it.live('records the PR title as it queues, so a waiting entry has one', () =>
    Effect.gen(function* () {
      const { queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')
      const waiting = yield* queues.enqueue(request(2), 'normal')

      // The fake gates name PR n "PR n"; the second waits behind the first.
      const titled = yield* until(
        queues,
        state => entry(state, waiting.id).facts.title !== undefined
      )

      expect(entry(titled, waiting.id).facts.title).toBe('PR 2')
      expect(EntryState.guards.Waiting(entry(titled, waiting.id).state)).toBe(true)
      expect(first.id).not.toBe(waiting.id)
    })
  )

  it.live('writes each change to the store: the entry, its queue, its log', () =>
    Effect.gen(function* () {
      const { store, gates, queues } = yield* setup
      const queued = yield* queues.enqueue(request(1), 'normal')
      const started = yield* gates.nextStarted

      yield* started.journal.record({ gateRun: 42 })
      yield* started.journal.log('gate run 42 dispatched')

      const written = yield* store.read(entryKey(oo, queued.id), Entry)
      const queue = yield* store.read(queueKey(oo), RepoQueue)

      assert(Option.isSome(written) && Option.isSome(queue), 'both are written')
      expect(EntryState.guards.Running(written.value.state)).toBe(true)
      expect(written.value.stage).toBe('preparing')
      expect(written.value.facts).toMatchObject({ gateRun: 42 })
      expect(queue.value.running?.id).toBe(queued.id)

      const lines = yield* queues.log(queued.id)

      expect(lines.map(line => line.replace(/^\S+ /u, ''))).toEqual([
        `queued #1 at ${sha('a')} (normal)`,
        'gate run 42 dispatched'
      ])
      expect((yield* queues.state).lastLines.get(queued.id)).toBe('gate run 42 dispatched')
    })
  )

  it.live(
    'resumes the gating entry after a restart, with its facts; the waiting keep their order',
    () =>
      Effect.gen(function* () {
        const store = yield* makeMemoryStore
        const gates = yield* fakeGates
        const before = yield* Scope.make()
        const queues = yield* startQueues(store, gates, before)
        const first = yield* queues.enqueue(request(1), 'normal')
        const gating = yield* gates.nextStarted

        yield* queues.enqueue(request(2), 'normal')
        yield* queues.enqueue(request(3), 'urgent')
        yield* gating.journal.record({
          quarantine: { applied: true, tests: 2, run: 900, commit: 'c1c1c1c1c1' }
        })
        yield* gating.journal.record({ dispatchedAt: 7, gateRun: 77 })
        yield* gating.journal.log('gate run 77 dispatched')
        yield* Scope.close(before, Exit.void)

        const after = yield* startQueues(store, gates, yield* Effect.scope)
        const resumed = yield* gates.nextStarted

        expect(resumed.request.pr).toBe(1)
        expect(resumed.facts).toMatchObject({ dispatchedAt: 7, gateRun: 77 })
        // What each live entry last said survives the restart.
        expect((yield* after.state).lastLines.get(first.id)).toBe('gate run 77 dispatched')
        expect(waitingPrs(yield* after.state)).toEqual([3, 2])

        yield* gates.finish(1, mergedAs(1))
        yield* until(after, ended(first.id))
        expect((yield* gates.nextStarted).request.pr).toBe(3)

        // Its history, through the restart.
        const history = entry(yield* after.state, first.id).history?.map(event => event.what)

        expect(history).toEqual([
          'queued (normal)',
          'its turn: gating',
          'quarantine: the list of run 900 (c1c1c1c), 2 test(s)',
          'gate run 77',
          'restarted: its gate resumed',
          `merged as ${sha('5').slice(0, 7)}`
        ])
      })
  )

  it.live('keeps what happened to an entry: queued again after a failure, moved, cancelled', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* gates.nextStarted
      yield* queues.enqueue(request(2), 'normal')
      yield* queues.enqueue(request(3), 'normal')
      yield* queues.move(oo, 3, QueueMove.cases.First.make({}))
      yield* queues.move(oo, 2, QueueMove.cases.Lane.make({ lane: 'urgent' }))
      yield* gates.finish(
        1,
        failed.make({ stage: 'gate', detail: 'run 4242: GitHub answered 404 Not Found' })
      )
      yield* until(queues, ended(first.id))
      // The urgent one next.
      expect((yield* gates.nextStarted).request.pr).toBe(2)

      const again = yield* queues.enqueue(request(1), 'urgent')
      const state = yield* queues.state
      const whats = (id: string) => entry(state, id).history?.map(event => event.what)

      expect(whats(again.id)).toEqual([
        'queued (urgent) again after failed at gate: run 4242: GitHub answered 404 Not Found'
      ])

      const second = [...state.entries.values()].find(each => each.request.pr === 2)
      const third = [...state.entries.values()].find(each => each.request.pr === 3)

      assert(second !== undefined && third !== undefined, 'both entries are known')
      expect(whats(second.id)).toEqual([
        'queued (normal)',
        'moved to the urgent lane',
        'its turn: gating'
      ])

      yield* queues.cancel(third.id)

      expect(entry(yield* queues.state, third.id).history?.map(event => event.what)).toEqual([
        'queued (normal)',
        'moved to the front of its lane',
        'cancelled while waiting'
      ])
    })
  )

  it.live('cancels a waiting entry: it never runs', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup

      yield* queues.enqueue(request(1), 'normal')
      yield* gates.nextStarted

      const second = yield* queues.enqueue(request(2), 'normal')
      const cancelled = yield* queues.cancel(second.id)

      expect(EntryState.guards.Cancelled(cancelled.state)).toBe(true)
      expect(waitingPrs(yield* queues.state)).toEqual([])
      expect(cancelled.facts.cleaned).toBe(true)
      expect(yield* gates.cleaned).toEqual([])
    })
  )

  it.live('cancels a gating entry: interrupted, cleaned up, and the next one starts', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* queues.enqueue(request(2), 'normal')

      const gating = yield* gates.nextStarted
      const cancelled = yield* queues.cancel(first.id)

      assert(EntryState.guards.Cancelled(cancelled.state), 'it is cancelled')
      expect(cancelled.state.detail).toBe('cancelled at preparing')
      expect(yield* gates.cleaned).toEqual([1])
      expect((yield* gates.nextStarted).request.pr).toBe(2)

      // A gate that outlived its cancel stops at its next step.
      expect(Exit.hasInterrupts(yield* Effect.exit(gating.journal.stage('gate')))).toBe(true)
      expect(entry(yield* queues.state, first.id).stage).toBe('preparing')
    })
  )

  it.live("keeps a cancelled entry's slot until its cleanup ends: the same PR waits", () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* gates.nextStarted
      yield* queues.enqueue(request(2), 'normal')
      yield* gates.holdCleanups

      const cancelling = yield* Effect.forkChild(queues.cancel(first.id))

      yield* until(queues, current =>
        EntryState.guards.Cancelled(
          current.entries.get(first.id)?.state ?? EntryState.cases.Waiting.make({})
        )
      )

      // Cleaning up: the slot is still #1's; #1 again is refused, #2 does not start.
      const again = yield* queues.enqueue(request(1), 'normal').pipe(Effect.flip)

      expect(again).toMatchObject({ reason: 'ALREADY_QUEUED' })
      expect((yield* queues.state).queues.get(oo)?.running?.id).toBe(first.id)

      yield* gates.releaseCleanups
      yield* Fiber.join(cancelling)

      expect((yield* gates.nextStarted).request.pr).toBe(2)
      expect(yield* gates.cleaned).toEqual([1])
      yield* queues.enqueue(request(1), 'normal')
    })
  )

  it.live("does a cancel's cleanup a restart cut short behind the start, holding its slot", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryStore
      const gates = yield* fakeGates
      const before = yield* Scope.make()
      const queues = yield* startQueues(store, gates, before)
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* gates.nextStarted
      yield* gates.holdCleanups

      const cancelling = yield* Effect.forkChild(queues.cancel(first.id))

      yield* until(queues, current =>
        EntryState.guards.Cancelled(
          current.entries.get(first.id)?.state ?? EntryState.cases.Waiting.make({})
        )
      )
      // The service stops mid-cleanup.
      yield* Fiber.interrupt(cancelling)
      yield* Scope.close(before, Exit.void)
      expect(yield* gates.cleaned).toEqual([])

      // The cleanup hangs (GitHub slow): the service starts and answers all the same, the slot
      // still the cancelled entry's, so #1 queued again waits for it.
      const after = yield* startQueues(store, gates, yield* Effect.scope)

      expect((yield* after.state).queues.get(oo)?.running?.id).toBe(first.id)
      expect(yield* after.enqueue(request(1), 'normal').pipe(Effect.flip)).toMatchObject({
        reason: 'ALREADY_QUEUED'
      })

      const second = yield* after.enqueue(request(2), 'normal')

      expect(EntryState.guards.Waiting(entry(yield* after.state, second.id).state)).toBe(true)
      // #2 does not start while #1's cleanup holds the slot.
      expect(yield* gates.startedYet).toEqual(Option.none())

      yield* gates.releaseCleanups

      // Done: recorded, the slot free, the next entry gating.
      expect((yield* gates.nextStarted).request.pr).toBe(2)
      expect(yield* gates.cleaned).toEqual([1])
      expect(entry(yield* after.state, first.id).facts.cleaned).toBe(true)

      // Done once: another restart does not clean up again.
      yield* startQueues(store, gates, yield* Effect.scope)
      expect(yield* gates.cleaned).toEqual([1])
    })
  )

  it.live('refuses to cancel an entry landing, or one that ended', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')
      const gating = yield* gates.nextStarted

      yield* gating.journal.stage('landing')

      expect(yield* queues.cancel(first.id).pipe(Effect.flip)).toMatchObject({ reason: 'TOO_LATE' })

      yield* gates.finish(1, mergedAs(1))
      yield* until(queues, ended(first.id))

      expect(yield* queues.cancel(first.id).pipe(Effect.flip)).toMatchObject({ reason: 'ENDED' })
      expect(yield* queues.cancel('nope').pipe(Effect.flip)).toMatchObject({ reason: 'NOT_FOUND' })
    })
  )

  it.live('ends a gate that dies as failed where it was, and goes on', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1), 'normal')

      yield* queues.enqueue(request(2), 'normal')
      yield* gates.nextStarted
      yield* gates.crash(1, new Error('boom'))

      const state = yield* until(queues, ended(first.id))
      const outcome = entry(state, first.id).state

      assert(EntryState.guards.Ended(outcome), 'it ended')
      assert(GateOutcome.guards.Failed(outcome.outcome), 'it failed')
      expect(outcome.outcome.stage).toBe('preparing')
      // The status says the first line; the log keeps the whole trace.
      expect(outcome.outcome.detail).toMatch(/^merge-queue failed: .*boom/u)
      expect(outcome.outcome.detail).not.toContain('\n')

      const lines = yield* queues.log(first.id)

      expect(lines.some(line => / merge-queue failed: .*boom.* at /u.test(line))).toBe(true)
      expect((yield* gates.nextStarted).request.pr).toBe(2)
    })
  )

  it.live('watches a merged entry deploy as a task of its own: the queue moves on meanwhile', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const first = yield* queues.enqueue(request(1, { watchDeploy: true }), 'normal')

      yield* queues.enqueue(request(2), 'normal')
      yield* gates.nextStarted
      yield* gates.finish(1, mergedAs(1))

      const watch = yield* gates.nextWatch

      expect(watch.sha).toBe(sha('5'))
      expect(watch.known).toEqual(Option.none())
      // The queue did not wait for the deploy.
      expect((yield* gates.nextStarted).request.pr).toBe(2)

      yield* watch.onRun(500)

      const watching = entry(yield* queues.state, first.id).deploy

      assert(watching !== null && DeployWatch.guards.Watching(watching), 'it is watched')
      expect(watching.run).toBe(500)

      const outcome = { run: 500, conclusion: 'success', smoke: 'success', detail: 'ok' }

      yield* gates.deployed(1, outcome)

      const state = yield* until(queues, current => {
        const deploy = current.entries.get(first.id)?.deploy

        return deploy !== null && deploy !== undefined && DeployWatch.guards.Watched(deploy)
      })

      const done = entry(state, first.id).deploy

      assert(done !== null && DeployWatch.guards.Watched(done), 'it was watched')
      expect(done.outcome).toEqual(outcome)
    })
  )

  it.live('resumes a deploy watch after a restart, with the run it found', () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryStore
      const gates = yield* fakeGates
      const before = yield* Scope.make()
      const queues = yield* startQueues(store, gates, before)

      yield* queues.enqueue(request(1, { watchDeploy: true }), 'normal')
      yield* gates.nextStarted
      yield* gates.finish(1, mergedAs(1))
      yield* (yield* gates.nextWatch).onRun(500)
      yield* Scope.close(before, Exit.void)

      yield* startQueues(store, gates, yield* Effect.scope)

      expect((yield* gates.nextWatch).known).toEqual(Option.some(500))
    })
  )

  it.live('does not watch the deploy of a dry run, or of a gate that failed', () =>
    Effect.gen(function* () {
      const { gates, queues } = yield* setup
      const dry = yield* queues.enqueue(request(1, { watchDeploy: true, dry: true }), 'normal')

      yield* gates.nextStarted
      yield* gates.finish(1, mergedAs(1))

      const red = yield* queues.enqueue(request(2, { watchDeploy: true }), 'normal')

      yield* gates.nextStarted
      yield* gates.finish(2, failed.make({ stage: 'gate', detail: 'red' }))

      const state = yield* until(
        queues,
        current => ended(dry.id)(current) && ended(red.id)(current)
      )

      expect(entry(state, dry.id).deploy).toBe(null)
      expect(entry(state, red.id).deploy).toBe(null)
    })
  )

  it.live('moves waiting entries, and keeps a lane change on the entry', () =>
    Effect.gen(function* () {
      const { store, gates, queues } = yield* setup
      const gating = yield* queues.enqueue(request(1), 'normal')

      yield* gates.nextStarted

      for (const pr of [2, 3, 4]) yield* queues.enqueue(request(pr), 'normal')

      yield* queues.move(oo, 4, QueueMove.cases.First.make({}))
      expect(waitingPrs(yield* queues.state)).toEqual([4, 2, 3])

      yield* queues.move(oo, 2, QueueMove.cases.After.make({ after: 3 }))
      expect(waitingPrs(yield* queues.state)).toEqual([4, 3, 2])

      const moved = yield* queues.move(oo, 3, QueueMove.cases.Lane.make({ lane: 'urgent' }))

      expect(moved.waiting.map(place => [place.pr, place.lane])).toEqual([
        [3, 'urgent'],
        [4, 'normal'],
        [2, 'normal']
      ])

      const third = moved.waiting[0]

      assert(third !== undefined, 'the urgent entry is first')

      const written = yield* store.read(entryKey(oo, third.id), Entry)

      expect(Option.map(written, found => found.lane)).toEqual(Option.some('urgent'))

      const refused = yield* queues.move(oo, 1, QueueMove.cases.First.make({})).pipe(Effect.flip)

      expect(refused).toMatchObject({ reason: 'NOT_WAITING' })
      expect(gating.request.pr).toBe(1)
    })
  )
})
