import { createHash } from 'node:crypto'
import type { Stream } from 'effect'
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Result,
  Schema,
  Semaphore,
  SubscriptionRef
} from 'effect'
import type { DeployOutcome } from '../gate/deploy.ts'
import type { ParityReport } from '../gate/parity.ts'
import type { JournalOperations } from '../gate/journal.ts'
import { failed, GateOutcome } from '../gate/model.ts'
import type { GateFacts } from '../gate/model.ts'
import type { GateRequest } from '../gate/request.ts'
import { RepoName } from '../github/types.ts'
import { isStoreKey, Store } from '../store/store.ts'
import type { StoreError } from '../store/store.ts'
import {
  DeployWatch,
  Entry,
  EntryState,
  entriesFolder,
  entryId,
  entryKey,
  isLive,
  outcomeWords,
  queueKey,
  withEvent
} from './entry.ts'
import { Gates } from './gates.ts'
import {
  enqueue,
  finish,
  moveAfter,
  moveFirst,
  QueueLane,
  QueueRefusal,
  remove,
  RepoQueue,
  setLane,
  start
} from './order.ts'
import { emptyQueue, queued, restoreQueue } from './restore.ts'
import { describeRequired } from '../gate/required.ts'

/** Why the queues refused a request. */
export const QueueRefusalReason = Schema.Literals([
  /** The repository is not one `merge-queue` keeps a queue for. */
  'UNKNOWN_REPO',
  /** The pull request already has an entry, waiting or gating. */
  'ALREADY_QUEUED',
  /** No entry has this id. */
  'NOT_FOUND',
  /** The pull request has no waiting entry (a gating one cannot be moved). */
  'NOT_WAITING',
  /** `--after` names an entry of the other lane. */
  'OTHER_LANE',
  /** The entry is landing or merged: too late to cancel. */
  'TOO_LATE',
  /** The entry already ended. */
  'ENDED',
  /** The entry is not a dry gate that passed (only one has a parity with tm.sh). */
  'NOT_DRY'
])

export type QueueRefusalReason = typeof QueueRefusalReason.Type

export class QueueRefused extends Schema.TaggedError<QueueRefused>()('QueueRefused', {
  reason: QueueRefusalReason,
  detail: Schema.String
}) {}

/** A change to a waiting entry's place: to its lane's front, behind another, or to a lane. */
export const QueueMove = Schema.TaggedUnion({
  First: {},
  After: { after: Schema.Int },
  Lane: { lane: QueueLane }
})

export type QueueMove = typeof QueueMove.Type

/** The queues as the service holds them (each change written to the `Store` first). */
export type QueuesState = {
  readonly queues: ReadonlyMap<RepoName, RepoQueue>
  /** Every entry still live, and the ended ones kept (`keepEnded`). */
  readonly entries: ReadonlyMap<string, Entry>
  /** Each entry's last log line since the service started (the status's word on it). */
  readonly lastLines: ReadonlyMap<string, string>
}

export type MergeQueuesOperations = {
  /** Queues `request` behind the last entry of `lane`. */
  readonly enqueue: (
    request: GateRequest,
    lane: QueueLane
  ) => Effect.Effect<Entry, QueueRefused | StoreError>
  /**
   * Cancels entry `id`: a waiting one leaves the queue; a gating one is stopped (not once it is
   * landing), then its gate run cancelled and its gate branch deleted.
   */
  readonly cancel: (id: string) => Effect.Effect<Entry, QueueRefused | StoreError>
  /** Moves waiting `pr` of `repo`'s queue (`merge-queue queue move`). */
  readonly move: (
    repo: RepoName,
    pr: number,
    move: QueueMove
  ) => Effect.Effect<RepoQueue, QueueRefused | StoreError>
  /**
   * The parity of dry entry `id` with tm.sh's gate of its pull request (`tmRun`: the run tm.sh's
   * status file names), logged on the entry.
   */
  readonly parity: (
    id: string,
    tmRun: Option.Option<number>
  ) => Effect.Effect<ParityReport, QueueRefused>
  /** Entry `id`'s log, a line each. */
  readonly log: (id: string) => Effect.Effect<ReadonlyArray<string>, QueueRefused | StoreError>
  /**
   * Says `line` about entry `id` from outside its gate (the box's stall watch): its log, and its
   * history while it gates. Nothing for an entry no longer known.
   */
  readonly note: (id: string, line: string) => Effect.Effect<void, StoreError>
  readonly state: Effect.Effect<QueuesState>
  /** The state now, then after each change. */
  readonly changes: Stream.Stream<QueuesState>
}

/**
 * The merge queues: one per repository, each running one entry at a time through `Gates`, every
 * repository at once. Each change is written to the `Store` (an entry before its queue) before
 * it shows; a restart restores the queues from their entries and resumes the gating entry with
 * its facts (a dispatched run waited for again, never dispatched twice), and the deploy watches
 * still going. Only this service writes `merge-queue`'s state.
 */
export class MergeQueues extends Context.Service<MergeQueues, MergeQueuesOperations>()(
  '@merge-queue/MergeQueues'
) {}

export type QueuesSettings = {
  readonly repos: ReadonlyArray<RepoName>
  /** How long an ended entry is kept in the `Store` (and shown) after it ended. */
  readonly keepEnded: Duration.Duration
}

export const defaultKeepEnded = Duration.days(14)

/** Why a repository has no queue, and what to do. */
export const unknownRepoDetail = (repo: string) =>
  `No unique queue for ${repo}. Use owner/name to start a queue with ci merge.`

// A digest keeps a full name in one store segment. The marker precedes the first entry,
// so even an interrupted first enqueue can be restored without a configuration change.
const marker = (repo: RepoName) => `repositories/${createHash('sha256').update(repo).digest('hex')}`

const refused = (reason: QueueRefusalReason, detail: string) => new QueueRefused({ reason, detail })

const refusalOf = (refusal: QueueRefusal) =>
  QueueRefusal.$match(refusal, {
    AlreadyQueued: ({ pr }) =>
      refused(
        'ALREADY_QUEUED',
        [
          `#${pr} is already queued: follow it (merge-queue queue shows its id; merge-queue wait`,
          '<id>), or cancel it first'
        ].join(' ')
      ),
    NotWaiting: ({ pr }) =>
      refused(
        'NOT_WAITING',
        [
          `#${pr} is not waiting: only a waiting entry moves (merge-queue queue shows the`,
          'waiting ones)'
        ].join(' ')
      ),
    OtherLane: ({ pr, after }) =>
      refused(
        'OTHER_LANE',
        [
          `#${pr} and #${after} are in different lanes: move #${pr} to #${after}'s lane first`,
          '(--urgent or --normal)'
        ].join(' ')
      )
  })

/** The quarantine list a gate run applies, in an event's words (its log names every test). */
const quarantineWords = (quarantine: NonNullable<GateFacts['quarantine']>) => {
  if (!quarantine.applied) return `quarantine: no list (${quarantine.note ?? 'none'})`

  const run = quarantine.run ?? '?'
  const commit = (quarantine.commit ?? '?').slice(0, 7)

  return `quarantine: the list of run ${run} (${commit}), ${quarantine.tests} test(s)`
}

/**
 * The latest entry of `repo`'s pull request `pr` that ended without merging (still kept): what a
 * new entry of it is queued again after.
 */
const previousOf = (entries: Iterable<Entry>, repo: RepoName, pr: number) =>
  [...entries]
    .filter(
      entry =>
        entry.request.repo === repo &&
        entry.request.pr === pr &&
        !isLive(entry) &&
        !(EntryState.guards.Ended(entry.state) && GateOutcome.guards.Merged(entry.state.outcome))
    )
    .toSorted((left, right) => right.enqueuedAt - left.enqueuedAt)[0]

/** How an entry was queued, in an event's words: again after how its previous one ended. */
const queuedWords = (lane: QueueLane, previous: Entry | undefined) => {
  const queued = `queued (${lane})`

  if (previous === undefined) return queued

  const how = EntryState.match(previous.state, {
    Waiting: () => 'its previous entry',
    Running: () => 'its previous entry',
    Ended: ({ outcome }) => outcomeWords(outcome),
    Cancelled: ({ detail }) => detail
  })

  return `${queued} again after ${how}`
}

// The stages of a gating entry past which a cancel would leave a merge half done.
const tooLateToCancel: ReadonlySet<string> = new Set(['landing', 'merged', 'done'])

const without = <V>(map: ReadonlyMap<string, V>, key: string) => {
  const next = new Map(map)

  next.delete(key)

  return next
}

/** Reads the entries and queues of `repos`, dropping ended entries past `keepEnded`. */
const restore = (settings: QueuesSettings) =>
  Effect.gen(function* () {
    const store = yield* Store
    const now = yield* Clock.currentTimeMillis
    const entries = new Map<string, Entry>()
    const queues = new Map<RepoName, RepoQueue>()

    const repos = new Set(settings.repos)

    for (const key of yield* store.list('repositories')) {
      const saved = yield* store.read(key, RepoName)

      if (Option.isSome(saved) && isStoreKey(saved.value) && key === marker(saved.value)) {
        repos.add(saved.value)
      }
    }

    for (const repo of repos) {
      const keys = yield* store.list(entriesFolder(repo))

      const read = yield* Effect.forEach(keys, key =>
        store
          .read(key, Entry)
          .pipe(
            Effect.catch(error =>
              Effect.logWarning(`${key} is unreadable, left as it is: ${error.message}`).pipe(
                Effect.as(Option.none<Entry>())
              )
            )
          )
      )

      const found = read.flatMap(Option.toArray)

      const expired = found.filter(entry => {
        const endedAt = EntryState.match(entry.state, {
          Waiting: () => undefined,
          Running: () => undefined,
          Ended: ({ endedAt }) => endedAt,
          Cancelled: ({ endedAt }) => endedAt
        })

        const watching = entry.deploy !== null && DeployWatch.guards.Watching(entry.deploy)

        return (
          endedAt !== undefined &&
          !watching &&
          now - endedAt > Duration.toMillis(settings.keepEnded)
        )
      })

      yield* Effect.forEach(expired, entry => store.remove(entryKey(repo, entry.id)))

      const kept = found.filter(entry => !expired.includes(entry))

      const document = yield* store
        .read(queueKey(repo), RepoQueue)
        .pipe(Effect.orElseSucceed(Option.none))

      const { queue, reset } = restoreQueue(repo, document, kept)
      const resetIds = new Set(reset.map(entry => entry.id))

      yield* Effect.forEach(reset, entry => store.write(entryKey(repo, entry.id), Entry, entry))
      yield* store.write(queueKey(repo), RepoQueue, queue)

      for (const entry of kept) {
        entries.set(
          entry.id,
          resetIds.has(entry.id) ? (reset.find(each => each.id === entry.id) ?? entry) : entry
        )
      }

      queues.set(repo, queue)
    }

    // What each live entry last said, from its log (the status's word on it after a restart).
    const lastLines = new Map<string, string>()

    for (const entry of entries.values()) {
      if (!EntryState.guards.Waiting(entry.state) && !EntryState.guards.Running(entry.state))
        continue

      const lines = yield* store
        .lines(entryKey(entry.request.repo, entry.id))
        .pipe(Effect.orElseSucceed(() => []))

      const last = lines.at(-1)

      // A line is `<ISO time> <what was said>`.
      if (last !== undefined) lastLines.set(entry.id, last.replace(/^\S+ /u, ''))
    }

    return { queues, entries, lastLines } satisfies QueuesState
  })

/** The merge queues over the `Store` and `Gates`, their loops and watches in the layer's scope. */
export const makeMergeQueues = (settings: QueuesSettings) =>
  Effect.gen(function* () {
    const store = yield* Store
    const gates = yield* Gates
    const scope = yield* Effect.scope
    const lock = yield* Semaphore.make(1)
    const locked = lock.withPermits(1)
    const state = yield* SubscriptionRef.make<QueuesState>(yield* restore(settings))
    const fibers = yield* Ref.make<ReadonlyMap<string, Fiber.Fiber<GateOutcome>>>(new Map())
    // Cancelled entries whose cleanup still runs: each holds its queue's slot until it ends.
    const cleaning = yield* Ref.make<ReadonlySet<string>>(new Set())
    const wakes = new Map<RepoName, Queue.Queue<void>>()

    const restored = [...(yield* SubscriptionRef.get(state)).queues.keys()]

    for (const repo of restored) wakes.set(repo, yield* Queue.sliding<void>(1))

    const wake = (repo: RepoName) => {
      const queue = wakes.get(repo)

      return queue === undefined ? Effect.void : Queue.offer(queue, undefined).pipe(Effect.asVoid)
    }

    const entryOf = (id: string) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(current => Option.fromNullishOr(current.entries.get(id)))
      )

    const saveEntry = (entry: Entry) =>
      store.write(entryKey(entry.request.repo, entry.id), Entry, entry).pipe(
        Effect.andThen(
          SubscriptionRef.update(state, current => ({
            ...current,
            entries: new Map(current.entries).set(entry.id, entry)
          }))
        )
      )

    const saveQueue = (queue: RepoQueue) =>
      store.write(queueKey(queue.repo), RepoQueue, queue).pipe(
        Effect.andThen(
          SubscriptionRef.update(state, current => ({
            ...current,
            queues: new Map(current.queues).set(queue.repo, queue)
          }))
        )
      )

    const queueOf = (repo: RepoName) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(current => current.queues.get(repo) ?? emptyQueue(repo))
      )

    const appendLog = (entry: Entry, line: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis

        yield* store.append(
          entryKey(entry.request.repo, entry.id),
          `${new Date(at).toISOString()} ${line}`
        )
        yield* SubscriptionRef.update(state, current => ({
          ...current,
          lastLines: new Map(current.lastLines).set(entry.id, line)
        }))
      })

    /**
     * An entry's journal for its gate: each fact and stage written before the gate goes on. A gate
     * whose entry was cancelled stops at its next fact or stage (it interrupts itself), so a cancel
     * and a stage never cross: once the gate entered `landing`, a cancel is refused. A state that
     * cannot be written ends the gate (a defect: the entry fails, rather than resume wrongly).
     */
    const journalFor = (entry: Entry): JournalOperations => {
      const change = (update: (current: Entry, at: number) => Entry) =>
        locked(
          Effect.gen(function* () {
            const current = yield* entryOf(entry.id)

            if (Option.isNone(current) || !EntryState.guards.Running(current.value.state))
              return false

            yield* saveEntry(update(current.value, yield* Clock.currentTimeMillis))

            return true
          })
        ).pipe(
          Effect.orDie,
          Effect.flatMap(going => (going ? Effect.void : Effect.interrupt))
        )

      return {
        facts: entryOf(entry.id).pipe(
          Effect.map(current =>
            Option.match(current, { onNone: () => entry.facts, onSome: found => found.facts })
          )
        ),
        record: added =>
          change((current, at) => {
            const updated = { ...current, facts: { ...current.facts, ...added }, updatedAt: at }
            const run = added.gateRun

            const quarantined =
              added.quarantine === undefined
                ? updated
                : withEvent(updated, at, quarantineWords(added.quarantine))

            // The base's other required checks, each time their states change (`required.ts`).
            const listed =
              added.requiredChecks === undefined ||
              describeRequired(added.requiredChecks) ===
                describeRequired(current.facts.requiredChecks ?? [])
                ? quarantined
                : withEvent(
                    quarantined,
                    at,
                    `required checks: ${describeRequired(added.requiredChecks)}`
                  )

            return run === undefined || run === current.facts.gateRun
              ? listed
              : withEvent(listed, at, `gate run ${run}`)
          }),
        stage: stage =>
          change((current, at) => ({ ...current, stage, stageAt: at, updatedAt: at })),
        currentStage: entryOf(entry.id).pipe(
          Effect.map(current =>
            Option.match(current, { onNone: () => entry.stage, onSome: found => found.stage })
          )
        ),
        log: line => appendLog(entry, line).pipe(Effect.orDie)
      }
    }

    // The deploy watch's journal: its log is the entry's; its stage and facts are not the gate's.
    const watchJournal = (entry: Entry): JournalOperations => ({
      facts: Effect.succeed(entry.facts),
      record: () => Effect.void,
      stage: () => Effect.void,
      currentStage: Effect.succeed(entry.stage),
      log: line =>
        appendLog(entry, line).pipe(
          Effect.catch(error =>
            Effect.logError(`${entry.id}: the log is unwritable: ${error.message}`)
          )
        )
    })

    const updateDeploy = (id: string, update: (watch: DeployWatch, at: number) => DeployWatch) =>
      locked(
        Effect.gen(function* () {
          const current = yield* entryOf(id)

          if (Option.isNone(current) || current.value.deploy === null) return

          const at = yield* Clock.currentTimeMillis

          yield* saveEntry({
            ...current.value,
            deploy: update(current.value.deploy, at),
            updatedAt: at
          })
        })
      ).pipe(
        Effect.catch(error =>
          Effect.logError(`${id}: the deploy watch is unwritable: ${error.message}`)
        )
      )

    /** Starts the deploy watch of a merged entry still to be watched, in the service's scope. */
    const startWatch = (entry: Entry) =>
      Effect.gen(function* () {
        if (!EntryState.guards.Ended(entry.state)) return

        const outcome = entry.state.outcome

        if (!GateOutcome.guards.Merged(outcome)) return

        if (entry.deploy === null || !DeployWatch.guards.Watching(entry.deploy)) return

        const watch = gates.watchDeploy(
          entry.request,
          watchJournal(entry),
          outcome.sha,
          Option.fromNullishOr(entry.deploy.run),
          run =>
            updateDeploy(entry.id, current =>
              DeployWatch.guards.Watching(current) ? { ...current, run } : current
            )
        )

        yield* watch.pipe(
          Effect.flatMap((deployed: DeployOutcome) =>
            updateDeploy(entry.id, (_current, at) =>
              DeployWatch.cases.Watched.make({ endedAt: at, outcome: deployed })
            )
          ),
          Effect.forkIn(scope)
        )
      })

    /** The gating entry ended with `outcome` (unless cancelled meanwhile): the queue moves on. */
    const ended = (id: string, outcome: GateOutcome) =>
      locked(
        Effect.gen(function* () {
          const current = yield* entryOf(id)

          if (Option.isNone(current) || !EntryState.guards.Running(current.value.state)) {
            return Option.none<Entry>()
          }

          const entry = current.value
          const at = yield* Clock.currentTimeMillis

          const watched =
            GateOutcome.guards.Merged(outcome) && entry.request.watchDeploy && !entry.request.dry

          const done: Entry = {
            ...withEvent(entry, at, outcomeWords(outcome)),
            stage: 'done',
            stageAt: at,
            updatedAt: at,
            state: EntryState.cases.Ended.make({ endedAt: at, outcome }),
            deploy: watched ? DeployWatch.cases.Watching.make({ since: at, run: null }) : null
          }

          yield* saveEntry(done)
          yield* saveQueue(finish(yield* queueOf(entry.request.repo), id))

          return Option.some(done)
        })
      ).pipe(
        Effect.flatMap(done =>
          Option.match(done, { onNone: () => Effect.void, onSome: startWatch })
        )
      )

    /**
     * The entry `repo`'s queue runs next: the gating one a restart found (resumed), else the
     * first waiting one, started. None when the queue is idle, or its slot is still held by a
     * cancelled entry being cleaned up (the cleanup wakes the queue). A slot named for an entry
     * no longer gating (it ended before its queue was written) is freed, never run again.
     */
    const next = (repo: RepoName) =>
      locked(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state)
          const named = current.queues.get(repo) ?? emptyQueue(repo)
          const holder = named.running === null ? undefined : current.entries.get(named.running.id)

          // Gating still: the service restarted mid-gate (a gate otherwise ends before the next).
          if (holder !== undefined && EntryState.guards.Running(holder.state)) {
            const resumed = withEvent(
              holder,
              yield* Clock.currentTimeMillis,
              'restarted: its gate resumed'
            )

            yield* saveEntry(resumed)

            return Option.some(resumed)
          }

          if (named.running !== null && (yield* Ref.get(cleaning)).has(named.running.id)) {
            return Option.none<Entry>()
          }

          const queue = named.running === null ? named : finish(named, named.running.id)

          if (queue !== named) yield* saveQueue(queue)

          const started = start(queue)

          if (started.running === null) return Option.none<Entry>()

          const entry = current.entries.get(started.running.id)

          // An entry the queue names but the state lacks cannot gate: it leaves the queue.
          if (entry === undefined) {
            yield* saveQueue(finish(started, started.running.id))
            yield* wake(repo)

            return Option.none<Entry>()
          }

          const at = yield* Clock.currentTimeMillis

          const running: Entry = {
            ...withEvent(entry, at, 'its turn: gating'),
            state: EntryState.cases.Running.make({ startedAt: at }),
            updatedAt: at
          }

          yield* saveEntry(running)
          yield* saveQueue(started)

          return Option.some(running)
        })
      )

    /**
     * A cancelled entry's cleanup (its gate run cancelled, its gate branch deleted), then the fact
     * that it is done, so a restart does it only when it was cut short.
     */
    const cleanUp = (entry: Entry) =>
      gates.cleanup(entry.request, journalFor(entry)).pipe(
        Effect.andThen(
          locked(
            Effect.gen(function* () {
              const current = yield* entryOf(entry.id)

              if (Option.isNone(current)) return

              const at = yield* Clock.currentTimeMillis

              yield* saveEntry({
                ...current.value,
                facts: { ...current.value.facts, cleaned: true },
                updatedAt: at
              })
            })
          )
        ),
        Effect.catch(error =>
          Effect.logError(`${entry.id}: its cleanup could not be recorded: ${error.message}`)
        )
      )

    /** One entry's gate, to its end; a defect ends it as failed where it was. */
    const runEntry = (entry: Entry) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(gates.run(entry.request, journalFor(entry)))

        yield* Ref.update(fibers, map => new Map(map).set(entry.id, fiber))

        const exit = yield* Fiber.await(fiber)

        yield* Ref.update(fibers, map => without(map, entry.id))

        if (Exit.isSuccess(exit)) return yield* ended(entry.id, exit.value)

        // Interrupted: cancelled (the cancel ended it). A restart interrupts the loop itself.
        if (Cause.hasInterruptsOnly(exit.cause)) return

        const stage = Option.match(yield* entryOf(entry.id), {
          onNone: () => entry.stage,
          onSome: found => found.stage
        })

        // The whole trace in the log; its first line in the outcome (the status's detail).
        const trace = Cause.pretty(exit.cause)

        yield* appendLog(entry, `merge-queue failed: ${trace}`).pipe(Effect.ignore)
        yield* ended(
          entry.id,
          failed.make({ stage, detail: `merge-queue failed: ${trace.split('\n')[0] ?? ''}` })
        )
      })

    /** `repo`'s queue, forever: each entry in turn, then a wait for the next. */
    const loop = (repo: RepoName) =>
      Effect.gen(function* () {
        const woken = wakes.get(repo)

        for (;;) {
          const entry = yield* next(repo)

          if (Option.isSome(entry)) yield* runEntry(entry.value)
          else if (woken !== undefined) yield* Queue.take(woken)
        }
      }).pipe(
        Effect.catch(error =>
          Effect.logError(`${repo}'s queue stopped on its state: ${error.message}`).pipe(
            Effect.andThen(Effect.sleep(Duration.seconds(5)))
          )
        ),
        Effect.forever
      )

    const lookup = (id: string) =>
      entryOf(id).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() =>
          refused('NOT_FOUND', `no entry ${id}: merge-queue queue lists the entries and their ids`)
        )
      )

    const operations: MergeQueuesOperations = {
      enqueue: (request, lane) =>
        Effect.gen(function* () {
          const entry = yield* locked(
            Effect.gen(function* () {
              const current = yield* SubscriptionRef.get(state)
              const queue = current.queues.get(request.repo) ?? emptyQueue(request.repo)

              if (!isStoreKey(request.repo)) {
                return yield* refused('UNKNOWN_REPO', unknownRepoDetail(request.repo))
              }

              if (!wakes.has(request.repo)) {
                yield* store.write(marker(request.repo), RepoName, request.repo)
                wakes.set(request.repo, yield* Queue.sliding<void>(1))
                yield* loop(request.repo).pipe(Effect.interruptible, Effect.forkIn(scope))
              }

              let at = yield* Clock.currentTimeMillis

              while (current.entries.has(entryId(request.repo, request.pr, at))) at += 1

              const id = entryId(request.repo, request.pr, at)
              const place = { id, pr: request.pr, lane, enqueuedAt: at, boxPriority: null }
              const added = enqueue(queue, place)

              if (Result.isFailure(added)) return yield* refusalOf(added.failure)

              const fresh: Entry = {
                ...place,
                request,
                stage: 'queued',
                stageAt: at,
                updatedAt: at,
                facts: {},
                state: EntryState.cases.Waiting.make({}),
                deploy: null
              }

              const previous = previousOf(current.entries.values(), request.repo, request.pr)
              const created = withEvent(fresh, at, queuedWords(lane, previous))

              yield* saveEntry(created)
              yield* saveQueue(added.success)
              yield* wake(request.repo)

              return created
            }).pipe(Effect.uninterruptible)
          )

          yield* appendLog(
            entry,
            [
              `queued #${request.pr} at ${request.head} (${lane}`,
              `${request.dry ? ', dry' : ''})`
            ].join('')
          )

          // Its title from the start, so a waiting entry shows it (the gate reads it again when it
          // prepares, and that one stands): read beside the queue, never holding the request up.
          yield* gates.title(request).pipe(
            Effect.flatMap(title =>
              Option.match(title, {
                onNone: () => Effect.void,
                // Waiting or already gating (a title the gate read stands), whatever its state.
                onSome: found =>
                  locked(
                    entryOf(entry.id).pipe(
                      Effect.flatMap(current =>
                        Option.isSome(current) && current.value.facts.title === undefined
                          ? saveEntry({
                              ...current.value,
                              facts: { ...current.value.facts, title: found }
                            })
                          : Effect.void
                      )
                    )
                  )
              })
            ),
            Effect.ignore,
            Effect.forkIn(scope)
          )

          return entry
        }),
      cancel: id =>
        Effect.gen(function* () {
          const { entry, wasRunning } = yield* locked(
            Effect.gen(function* () {
              const current = yield* lookup(id)
              const at = yield* Clock.currentTimeMillis
              const queue = yield* queueOf(current.request.repo)

              // A cancelled entry keeps the stage it was cancelled at.
              const cancelled = (detail: string): Entry => ({
                ...withEvent(current, at, detail),
                updatedAt: at,
                state: EntryState.cases.Cancelled.make({ endedAt: at, detail })
              })

              if (EntryState.guards.Waiting(current.state)) {
                // Nothing to clean up: it never gated.
                const waited = cancelled('cancelled while waiting')
                const entry = { ...waited, facts: { ...waited.facts, cleaned: true } }

                yield* saveEntry(entry)
                yield* saveQueue(remove(queue, current.request.pr))

                return { entry, wasRunning: false }
              }

              if (EntryState.guards.Running(current.state)) {
                if (tooLateToCancel.has(current.stage)) {
                  return yield* refused(
                    'TOO_LATE',
                    [
                      `${id} is ${current.stage}: too late to cancel; wait for its end`,
                      `(merge-queue wait ${id})`
                    ].join(' ')
                  )
                }

                const entry = cancelled(`cancelled at ${current.stage}`)

                // The slot stays the entry's until its cleanup ends: the same PR queued again
                // meanwhile is refused, so the cleanup never deletes a new gate's branch.
                yield* saveEntry(entry)
                yield* Ref.update(cleaning, ids => new Set(ids).add(id))

                return { entry, wasRunning: true }
              }

              return yield* refused('ENDED', `${id} already ended: merge-queue log ${id} says how`)
            })
          )

          yield* appendLog(
            entry,
            wasRunning ? `cancelled at ${entry.stage}` : 'cancelled while waiting'
          )

          if (wasRunning) {
            const release = locked(
              Effect.gen(function* () {
                yield* Ref.update(cleaning, ids => {
                  const left = new Set(ids)

                  left.delete(id)

                  return left
                })
                yield* saveQueue(finish(yield* queueOf(entry.request.repo), id))
              })
            )

            yield* Effect.gen(function* () {
              const fiber = (yield* Ref.get(fibers)).get(id)

              if (fiber !== undefined) yield* Fiber.interrupt(fiber)

              yield* cleanUp(entry)
            }).pipe(Effect.ensuring(release.pipe(Effect.ignore)))
          }

          yield* wake(entry.request.repo)

          return entry
        }),
      move: (repo, pr, move) =>
        locked(
          Effect.gen(function* () {
            const current = yield* SubscriptionRef.get(state)
            const queue = current.queues.get(repo)

            if (queue === undefined) return yield* refused('UNKNOWN_REPO', unknownRepoDetail(repo))

            const moved = QueueMove.match(move, {
              First: () => moveFirst(queue, pr),
              After: ({ after }) => moveAfter(queue, pr, after),
              Lane: ({ lane }) => setLane(queue, pr, lane)
            })

            if (Result.isFailure(moved)) return yield* refusalOf(moved.failure)

            const place = moved.success.waiting.find(each => each.pr === pr)
            const entry = place === undefined ? undefined : current.entries.get(place.id)

            if (entry !== undefined && place !== undefined) {
              const what = QueueMove.match(move, {
                First: () => 'moved to the front of its lane',
                After: ({ after }) => `moved behind #${after}`,
                Lane: ({ lane }) => `moved to the ${lane} lane`
              })

              yield* saveEntry({
                ...withEvent(entry, yield* Clock.currentTimeMillis, what),
                lane: place.lane
              })
            }

            yield* saveQueue(moved.success)

            return moved.success
          })
        ),
      parity: (id, tmRun) =>
        Effect.gen(function* () {
          const entry = yield* lookup(id)

          const dry = EntryState.guards.Ended(entry.state)
            ? Option.liftPredicate(entry.state.outcome, GateOutcome.guards.DryPassed)
            : Option.none()

          if (Option.isNone(dry)) {
            return yield* refused(
              'NOT_DRY',
              `${id} is not a dry gate that passed: parity compares one (merge-queue merge --dry)`
            )
          }

          return yield* gates.parity(entry.request, watchJournal(entry), dry.value, tmRun)
        }),
      log: id =>
        lookup(id).pipe(
          Effect.flatMap(entry => store.lines(entryKey(entry.request.repo, entry.id)))
        ),
      note: (id, line) =>
        locked(
          Effect.gen(function* () {
            const current = yield* entryOf(id)

            if (Option.isNone(current)) return

            yield* appendLog(current.value, line)

            if (EntryState.guards.Running(current.value.state)) {
              yield* saveEntry(withEvent(current.value, yield* Clock.currentTimeMillis, line))
            }
          })
        ),
      state: SubscriptionRef.get(state),
      changes: SubscriptionRef.changes(state)
    }

    // A cancel's cleanup a restart cut short runs again behind the start (the API answers
    // meanwhile), holding its queue's slot as a cancel's cleanup does: no gate of that queue (the
    // same pull request queued again above all) starts until it ends, so it never deletes a new
    // gate's branch.
    for (const entry of (yield* SubscriptionRef.get(state)).entries.values()) {
      if (!EntryState.guards.Cancelled(entry.state) || entry.facts.cleaned === true) continue

      const repo = entry.request.repo
      const queue = yield* queueOf(repo)
      // When another entry holds the slot, the cleanup runs beside it, which is safe: it cancels
      // only its own gate's run (recorded, or found by its own merge), and deletes `gate/pr-<N>`
      // only under a lease on its own merge (`push --force-with-lease`), so even a holder gating
      // the same pull request again keeps its run and its branch.
      const holds = queue.running === null

      if (holds) {
        yield* saveQueue({ ...queue, running: queued(entry) })
        yield* Ref.update(cleaning, ids => new Set(ids).add(entry.id))
      }

      const release = locked(
        Effect.gen(function* () {
          yield* Ref.update(cleaning, ids => {
            const left = new Set(ids)

            left.delete(entry.id)

            return left
          })
          yield* saveQueue(finish(yield* queueOf(repo), entry.id))
        })
      ).pipe(Effect.andThen(wake(repo)), Effect.ignore)

      yield* appendLog(entry, 'cleaning up after a restart').pipe(
        Effect.ignore,
        Effect.andThen(cleanUp(entry)),
        Effect.ensuring(holds ? release : Effect.void),
        Effect.forkIn(scope)
      )
    }

    for (const repo of restored) yield* loop(repo).pipe(Effect.forkIn(scope))

    for (const entry of (yield* SubscriptionRef.get(state)).entries.values())
      yield* startWatch(entry)

    return operations
  })

/** The merge queues as a layer: their loops run, and stop, with it. */
export const mergeQueuesLayer = (settings: QueuesSettings) =>
  Layer.effect(MergeQueues)(makeMergeQueues(settings))
