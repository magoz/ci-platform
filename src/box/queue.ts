import { Option, Schema } from 'effect'
import type { Types } from 'effect'
import type { CiRun, WorkflowStage } from '../api/box.ts'
import type {
  BoxQueue,
  ListenerStatus,
  MinterState,
  QueueClass,
  QueueItem,
  QueueMerge
} from '../api/queue.ts'
import type { QueueRun } from '../api/queue.ts'
import type { EntryEvent } from '../queue/entry.ts'
import { defaultRepoConfig } from '../gate/config.ts'
import { minterOwnSlots, parseEnv } from './env.ts'
import { eventFrom, gatePr } from './github.ts'
import {
  listenerFresh,
  listenerRuns,
  listenerLeftOut,
  parseListenerQueue,
  queueClassOf
} from './listener.ts'
import type { ListenerQueueFile } from './listener.ts'
import type { GateFile } from './summary.ts'

/**
 * The one box queue (box `ci-runner/ci-runner.md`, § The box queue): the minter's `queue.json` (its
 * admission, in its order, each run's class), its heartbeat `queue.checked`, and `merge-queue`'s
 * own merges, as `GET /api/status` serves them (`queue`). The minter orders; this only shows.
 */

const NullableString = Schema.NullOr(Schema.String)

/** A run as the minter writes it. */
const MinterQueueRun = Schema.Struct({
  repo: Schema.String,
  id: Schema.Number,
  lane: Schema.Literals(['full', 'light']),
  class: Schema.String,
  reason: Schema.optionalKey(NullableString),
  started: Schema.optionalKey(NullableString),
  event: Schema.optionalKey(NullableString),
  branch: Schema.optionalKey(NullableString)
})

type MinterQueueRun = typeof MinterQueueRun.Type

/** `queue.json`, version 1: its poll's time (unix s), the class order, and the runs. */
export const MinterQueueFile = Schema.Struct({
  version: Schema.Literal(1),
  at: Schema.Number,
  order: Schema.Array(Schema.String),
  admitted: Schema.Array(MinterQueueRun),
  waiting: Schema.Array(MinterQueueRun),
  skipped: Schema.Array(MinterQueueRun)
})

export type MinterQueueFile = typeof MinterQueueFile.Type

/** `queue.checked`: the minter's last pass (unix s) and the slots waiting then. */
export const MinterHeartbeat = Schema.Struct({ at: Schema.Number, waiting_slots: Schema.Number })

export type MinterHeartbeat = typeof MinterHeartbeat.Type

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(MinterQueueFile))

const decodeHeartbeat = Schema.decodeUnknownOption(Schema.fromJsonString(MinterHeartbeat))

/**
 * The minter's two files and the listener's queue, parsed; each none when missing or unreadable (a
 * new version too).
 */
export const parseMinterQueue = (texts: {
  readonly queue: Option.Option<string>
  readonly checked: Option.Option<string>
  readonly listener?: Option.Option<string> | undefined
  readonly config?: Option.Option<string> | undefined
}) => ({
  file: Option.flatMap(texts.queue, decodeFile),
  heartbeat: Option.flatMap(texts.checked, decodeHeartbeat),
  listener: parseListenerQueue(texts.listener ?? Option.none()),
  /** The slots the minter answers (`config.env`); none without it. */
  minterSlots: Option.map(texts.config ?? Option.none(), text => minterOwnSlots(parseEnv(text)))
})

/**
 * A heartbeat older than this is a minter that stopped. It writes one each pass, about every
 * second, but a pass that polls GitHub and mints can take longer than 30 s.
 */
export const heartbeatStale = 120_000

/**
 * How long before the minter's poll a gate run dispatched still counts as not seen: its dispatch is
 * recorded before it is sent, and GitHub's lists lag behind it, so a poll just after the dispatch
 * may not list it yet (and with the box busy, no next poll would for hours).
 */
export const unseenLag = 60_000

/**
 * A gate run the minter's polls have left out this long after its dispatch, never admitted, while
 * the minter polls (a slot waits): stalled. GitHub's run lists, the minter's only way to find a
 * run it does not know yet, can leave a queued run out for hours (web run 48379123023,
 * 2026-12-09: 2 h, 16 slots free); merge-queue hints every gate run to the minter by id
 * (`src/box/hints.ts`), so a minter that reads hints finds it all the same. Ten minutes: dozens of
 * polls, where a run GitHub lists is seen in seconds.
 */
export const stallAfter = 10 * 60_000

/**
 * The minter as its heartbeat shows it now: polling (fresh, a slot waits), busy (fresh, no slot
 * waiting: no poll runs), no slots (fresh, and `config.env` gives every slot to the listener: it
 * answers none, ever), stopped (no heartbeat for `heartbeatStale`).
 */
export const minterStateOf = (
  heartbeat: Option.Option<MinterHeartbeat>,
  now: number,
  minterSlots: Option.Option<number> = Option.none()
) =>
  Option.match(heartbeat, {
    onNone: (): MinterState => 'stopped',
    onSome: (beat): MinterState =>
      now - beat.at * 1000 > heartbeatStale
        ? 'stopped'
        : Option.contains(minterSlots, 0)
          ? 'no-slots'
          : beat.waiting_slots > 0
            ? 'polling'
            : 'busy'
  })

/**
 * Its gate runs neither the minter nor the listener has listed: each `unseen` (not seen yet:
 * dispatched after the last look, or GitHub not showing it yet), or `stalled` once `stallAfter`
 * past its dispatch, never admitted, while a scheduler that would serve it looks and left it out:
 * the minter polling, or, for a gate run whose jobs ask for the listener's sets (their labels, as
 * the gate read them: `pool`), always (a run on its sets is assigned to it within seconds while it
 * runs, so ten minutes without it is a stall). A run whose jobs ask for the minter's labels, or
 * whose jobs the gate has not read yet, is the minter's, whatever the listener's `repos` say (a
 * repository it serves before its `BOX_POOL` flips still runs on the minter). The listener's runs
 * count only while its queue is fresh (`listenerFresh`): a stopped listener's last queue is no
 * evidence, its gates go unseen, then stalled, said with `cause: 'listener'` (the listener is not
 * running). A gate run that was admitted (`admittedAt`) and is no longer listed has ended: none. A
 * listener run of a repository the running listener left out (its `skipped`: its sets cannot be
 * made) stalls the same, the cause the listener, with why (`leftOut`).
 *
 * It relies on a run's first box wave asking for the box at once: a gate whose first machine job
 * waited on a hosted one longer than `stallAfter` would read as stalled though nothing is wrong
 * (web's heavy jobs need only `gate-verified`, which a gate's dispatch skips at once).
 */
export const unlistedGates = (input: {
  readonly file: Option.Option<MinterQueueFile>
  readonly heartbeat: Option.Option<MinterHeartbeat>
  readonly listener?: Option.Option<ListenerQueueFile> | undefined
  readonly minterSlots?: Option.Option<number> | undefined
  readonly now: number
  readonly merges: ReadonlyArray<QueueMergeView>
}) => {
  const known = input.listener ?? Option.none()
  const listenerRunning = listenerFresh(known, input.now)
  const listener = listenerRunning ? known : Option.none<ListenerQueueFile>()

  const listed = new Set([
    ...Option.match(input.file, {
      onNone: () => [],
      onSome: found =>
        [...found.admitted, ...found.waiting, ...found.skipped].map(run => keyOf(run.repo, run.id))
    }),
    ...listenerRuns(listener).map(run => keyOf(run.repo, run.id))
  ])

  const minterAsOf = Option.match(input.file, {
    onNone: () => -Infinity,
    onSome: found => found.at * 1000
  })

  const listenerAsOf = Option.match(listener, {
    onNone: () => -Infinity,
    onSome: found => found.at * 1000
  })

  const minterState = minterStateOf(input.heartbeat, input.now, input.minterSlots ?? Option.none())
  const minterPolling = minterState === 'polling'
  const minterHasNoSlots = minterState === 'no-slots'

  return input.merges.flatMap(merge => {
    const run = merge.gateRun

    if (merge.state !== 'gating' || run === undefined || listed.has(keyOf(merge.repo, run))) {
      return []
    }

    // The listener's when its run's jobs ask for its sets (their labels), else the minter's: the
    // listener's `repos` cannot say it (a repository it serves before its `BOX_POOL` flips).
    const served = merge.pool === 'listener'

    const leftOut = served ? listenerLeftOut(known, merge.repo, input.now) : Option.none<string>()

    // The listener's look is now while it runs; stopped, now is when its gate has waited to.
    const asOf = served
      ? Math.max(minterAsOf, listenerRunning ? listenerAsOf : input.now)
      : minterAsOf

    // A run on the minter's labels while it has no slots: nothing will ever serve it. Its look is
    // now, as a stopped listener's.
    const orphaned = merge.pool === 'minter' && minterHasNoSlots
    const looking = minterPolling || served || orphaned
    const dispatchedAt = merge.dispatchedAt ?? -Infinity

    // Admitted once, and no longer listed: it ended (the gate sees that at its next read).
    if (merge.admittedAt !== undefined && dispatchedAt < asOf - unseenLag) return []

    const since = orphaned ? Math.max(asOf, input.now) : asOf
    const stalled = looking && merge.admittedAt === undefined && since - dispatchedAt >= stallAfter
    const state = stalled ? ('stalled' as const) : ('unseen' as const)

    const cause: StallCause = orphaned
      ? { by: 'minter-no-slots' }
      : Option.isSome(leftOut)
        ? { by: 'listener', leftOut: { repo: merge.repo, why: leftOut.value } }
        : served && !listenerRunning
          ? { by: 'listener', leftOut: undefined }
          : { by: 'minter' }

    return [{ merge, run, cause, state }]
  })
}

/**
 * Why a gate run stalls: the minter (it polls and left the run out), the minter with no slots (the
 * run's jobs ask for its labels, and every slot is the listener's: nothing serves them), or the
 * listener (stopped, or running with the run's repository left out: `leftOut`, its repository and
 * why).
 */
export type StallCause =
  | { readonly by: 'minter' }
  | { readonly by: 'minter-no-slots' }
  | {
      readonly by: 'listener'
      readonly leftOut: { readonly repo: string; readonly why: string } | undefined
    }

/** One of `merge-queue`'s entries, as the queue places it. */
export type QueueMergeView = {
  readonly entry: string
  readonly repo: string
  readonly pr: number
  readonly title: string | undefined
  readonly queuedAt: number
  /**
   * Waiting its turn in its repository, preparing its gate, gating (its run dispatched), or past
   * its gate (its checks, its landing: no box run, not shown, but the one the next waits for).
   */
  readonly state: 'waiting' | 'preparing' | 'gating' | 'past-gate'
  /** Its stage (`checks`, `landing`…), said of one past its gate. */
  readonly stage: string
  /** Its gate run, once dispatched, and when it was dispatched (epoch ms). */
  readonly gateRun: number | undefined
  readonly dispatchedAt: number | undefined
  /** When its gate run's first box job started (the minter admitted it); none before. */
  readonly admittedAt?: number | undefined
  /**
   * Where its gate run's machine jobs ask to run, from their labels: the listener's sets or the
   * minter's labels; none until the gate read its jobs (the minter's rule meanwhile).
   */
  readonly pool?: 'listener' | 'minter' | undefined
  /** The class its gate run takes. */
  readonly class: QueueClass
  /** What happened to it (the entry's history), oldest first; none when nothing is kept. */
  readonly history: ReadonlyArray<EntryEvent> | undefined
  /** Its gate workflow's stages at the base's tip (`BoxStatus.gateStages`); none until read. */
  readonly stages?: ReadonlyArray<WorkflowStage> | undefined
}

/** A class's rank in `order` (0 the highest); with no order (oldest first), every class ranks 0. */
const rankIn = (order: ReadonlyArray<QueueClass>) => (value: QueueClass) => {
  if (order.length === 0) return 0

  const at = order.indexOf(value)

  return at === -1 ? order.length : at
}

const keyOf = (repo: string, id: number) => `${repo}#${id}`

type Unpositioned<T> = Omit<T, 'position'>

/**
 * The queue: the admitted runs, the waiting ones in the minter's order with the gate runs
 * `merge-queue` dispatched that the minter has not listed yet (`unseen`) and then its merges that
 * have no run yet each placed after the last waiting item its class ranks at or above, then the
 * skipped. Each run carries what
 * the box summary knows of it (`runs`: its title, pull request, jobs); one the summary has not read
 * yet has its URL and the minter's fields only. None when the minter left neither file.
 */
export const boxQueue = (input: {
  readonly file: Option.Option<MinterQueueFile>
  readonly heartbeat: Option.Option<MinterHeartbeat>
  readonly listener?: Option.Option<ListenerQueueFile> | undefined
  readonly minterSlots?: Option.Option<number> | undefined
  readonly now: number
  readonly runs: ReadonlyArray<CiRun>
  readonly merges: ReadonlyArray<QueueMergeView>
}): Option.Option<BoxQueue> => {
  const { file, heartbeat, now, runs, merges } = input
  const minterSlots = input.minterSlots ?? Option.none()
  const lastQueue = input.listener ?? Option.none()

  if (Option.isNone(file) && Option.isNone(heartbeat) && Option.isNone(lastQueue)) {
    return Option.none()
  }

  // The listener's runs while it runs (its queue fresh); a stopped one's are no longer shown.
  const listener = listenerFresh(lastQueue, now) ? lastQueue : Option.none<ListenerQueueFile>()

  // Classes as the minter names them, a new one too (shown as given, ranked by the order).
  const order = Option.match(file, { onNone: () => [], onSome: found => found.order })

  const rank = rankIn(order)
  const known = new Map(runs.map(run => [keyOf(run.repo, run.id), run]))
  const gating = merges.filter(merge => merge.state === 'gating')

  const runItem = (run: MinterQueueRun, state: QueueRun['state']): Unpositioned<QueueRun> => {
    const read = known.get(keyOf(run.repo, run.id))
    const branch = run.branch ?? read?.branch ?? ''
    const pr = gatePr(branch) ?? read?.pr
    const merge = gating.find(each => each.repo === run.repo && each.gateRun === run.id)

    const startedAt =
      run.started === null || run.started === undefined ? NaN : Date.parse(run.started)

    const title = merge?.title ?? read?.title
    const started = Number.isNaN(startedAt) ? read?.startedAt : startedAt

    const item: Types.Mutable<Unpositioned<QueueRun>> = {
      kind: 'run',
      state,
      repo: run.repo,
      id: run.id,
      url: read?.url ?? `https://github.com/${run.repo}/actions/runs/${run.id}`,
      lane: run.lane,
      class: run.class,
      event: run.event === undefined ? (read?.event ?? 'other') : eventFrom(run.event, branch),
      branch,
      jobs: read?.jobs ?? []
    }

    if (run.reason !== null && run.reason !== undefined) item.reason = run.reason

    if (pr !== undefined) item.pr = pr

    if (title !== undefined) item.title = title

    if (started !== undefined) item.startedAt = started

    if (read?.runningSince !== undefined) item.runningSince = read.runningSince

    if (read?.status !== undefined) item.status = read.status

    if (read?.conclusion !== undefined) item.conclusion = read.conclusion

    if (read?.workflow !== undefined) item.workflow = read.workflow

    if (read?.stages !== undefined) item.stages = read.stages

    if (merge !== undefined) item.entry = merge.entry

    if (merge?.history !== undefined) item.history = merge.history

    return item
  }

  const listed = Option.match(file, {
    onNone: () => ({ admitted: [], waiting: [], skipped: [] }),
    onSome: found => ({
      admitted: found.admitted.map(run => runItem(run, 'admitted')),
      waiting: found.waiting.map(run => runItem(run, 'waiting')),
      skipped: found.skipped.map(run => runItem(run, 'skipped'))
    })
  })

  // The listener's runs (box `ci-runner.md`, § The listener: web's from step 3), each in the
  // minter's terms (its lane, `release` for a gate's, `other` else) with the listener's jobs, the
  // admitted after the minter's, the waiting placed by class. A run the minter lists is its own.
  const minterListed = new Set(
    [...listed.admitted, ...listed.waiting, ...listed.skipped].map(item =>
      keyOf(item.repo, item.id)
    )
  )

  const fromListener = listenerRuns(listener)
    .filter(run => !minterListed.has(keyOf(run.repo, run.id)))
    .map(run => {
      const merge = gating.find(each => each.repo === run.repo && each.gateRun === run.id)
      const read = known.get(keyOf(run.repo, run.id))

      const item = runItem(
        {
          repo: run.repo,
          id: run.id,
          lane: run.lane,
          class: merge?.class ?? queueClassOf(run),
          started: read?.startedAt === undefined ? null : new Date(read.startedAt).toISOString()
        },
        run.state
      )

      return { ...item, jobs: run.jobs }
    })

  // Its gate runs neither scheduler has listed: unseen, or stalled (`unlistedGates`).
  const unseen = unlistedGates({
    file,
    heartbeat,
    listener: lastQueue,
    minterSlots,
    now,
    merges
  }).map(({ merge, run, state }) =>
    runItem(
      {
        repo: merge.repo,
        id: run,
        lane: 'full',
        class: merge.class,
        branch: `gate/pr-${merge.pr}`,
        event: 'workflow_dispatch'
      },
      state
    )
  )

  const waiting: Array<Unpositioned<QueueRun> | Unpositioned<QueueMerge>> = [...listed.waiting]

  // An item where its class puts it among the waiting: after the last one its class ranks at or
  // above (it would start after all of them).
  const place = (item: Unpositioned<QueueRun> | Unpositioned<QueueMerge>) => {
    const after = waiting.findLastIndex(each => rank(each.class) <= rank(item.class))

    waiting.splice(after + 1, 0, item)
  }

  for (const run of fromListener) if (run.state === 'waiting') place(run)

  // A gate run dispatched but not listed yet waits as any run of its class would, ahead of the
  // merges that have no run yet.
  for (const run of unseen) place(run)

  // A merge with no run yet, where its run will stand once dispatched, in its repository's queue
  // order (its lanes and moves: a later merge never ahead of an earlier one of its repository).
  const pending = merges.filter(merge => merge.state === 'waiting' || merge.state === 'preparing')

  for (const merge of pending) {
    // The one before it: its repository's merge holding the queue (gating, preparing, past it).
    const before = merges.find(
      each => each.repo === merge.repo && each.state !== 'waiting' && each !== merge
    )

    const detail =
      merge.state === 'preparing'
        ? 'preparing its gate'
        : before === undefined
          ? `next in ${merge.repo}'s merge queue`
          : before.state === 'past-gate'
            ? `waits for #${before.pr} (${before.stage}) in ${merge.repo}`
            : `waits for #${before.pr}'s gate in ${merge.repo}`

    const item: Types.Mutable<Unpositioned<QueueMerge>> = {
      kind: 'merge',
      state: merge.state === 'preparing' ? 'preparing' : 'waiting',
      repo: merge.repo,
      pr: merge.pr,
      entry: merge.entry,
      class: merge.class,
      lane: 'full',
      queuedAt: merge.queuedAt,
      detail
    }

    if (merge.title !== undefined) item.title = merge.title

    if (merge.stages !== undefined) item.stages = merge.stages

    if (merge.history !== undefined) item.history = merge.history

    place(item)
  }

  const admitted = [...listed.admitted, ...fromListener.filter(run => run.state === 'admitted')]

  const items = [...admitted, ...waiting, ...listed.skipped].map((item, at): QueueItem => ({
    ...item,
    position: at + 1
  }))

  const minter = minterStateOf(heartbeat, now, minterSlots)

  const queue: Types.Mutable<BoxQueue> = { minter, order, items }

  if (Option.isSome(file)) queue.asOf = file.value.at * 1000

  if (Option.isSome(heartbeat)) {
    queue.checkedAt = heartbeat.value.at * 1000
    queue.waitingSlots = heartbeat.value.waiting_slots
  }

  if (Option.isSome(lastQueue)) {
    // The repositories it left out, while it runs (a stopped one's say nothing now).
    const skipped = Option.match(listener, {
      onNone: () => [],
      onSome: found => found.skipped ?? []
    })

    const status: Types.Mutable<ListenerStatus> = {
      state: Option.isSome(listener) ? 'running' : 'stopped',
      at: lastQueue.value.at * 1000
    }

    if (skipped.length > 0) status.skipped = skipped.map(({ repo, why }) => ({ repo, why }))

    queue.listener = status
  }

  return Option.some<BoxQueue>(queue)
}

/**
 * The box summary's waiting runs in the minter's order (its `queue.json`), no longer sorted here;
 * those it does not list (not seen yet) after them, oldest first. Without the file, as they were.
 */
export const inMinterOrder = (
  waiting: ReadonlyArray<CiRun>,
  file: Option.Option<MinterQueueFile>
): ReadonlyArray<CiRun> =>
  Option.match(file, {
    onNone: () => waiting,
    onSome: found => {
      const places = new Map(found.waiting.map((run, at) => [keyOf(run.repo, run.id), at]))
      const placeOf = (run: CiRun) => places.get(keyOf(run.repo, run.id)) ?? places.size

      return waiting.toSorted((left, right) => placeOf(left) - placeOf(right))
    }
  })

/** The entries a queue view holds, as `QueuesState` keeps them (`src/queue/queues.ts`). */
export type QueueEntriesView = {
  readonly queues: ReadonlyArray<{
    readonly repo: string
    readonly running: string | undefined
    readonly waiting: ReadonlyArray<string>
  }>
  readonly entries: ReadonlyMap<
    string,
    {
      readonly id: string
      readonly request: { readonly repo: string; readonly pr: number; readonly dry: boolean }
      readonly lane: 'urgent' | 'normal'
      readonly enqueuedAt: number
      readonly stage: string
      readonly facts: {
        readonly mode?: 'shared' | 'exclusive'
        readonly title?: string
        readonly gateRun?: number
        readonly dispatchedAt?: number
        readonly admittedAt?: number
        readonly gatePool?: 'listener' | 'minter'
        readonly gateWorkflow?: string
        readonly gateBase?: string
      }
      readonly history?: ReadonlyArray<EntryEvent>
    }
  >
}

/**
 * The gate workflow file a merge of `repo` with no run yet will run, at its base's tip: the one
 * its latest gate dispatched, on that gate's base (`gateWorkflow`, `gateBase`: its config's), else
 * the default config's (`verify.yml` at `main`). A gate from before `gateBase` was recorded gives
 * its workflow at the default base.
 */
export const gateFileOf = (state: QueueEntriesView, repo: string): GateFile => {
  const latest = [...state.entries.values()]
    .filter(entry => entry.request.repo === repo && entry.facts.gateWorkflow !== undefined)
    .toSorted((left, right) => right.enqueuedAt - left.enqueuedAt)[0]

  const workflow = latest?.facts.gateWorkflow ?? defaultRepoConfig.verify.workflow
  const base = latest?.facts.gateBase ?? defaultRepoConfig.base

  return { repo, path: `.github/workflows/${workflow}`, ref: base }
}

/** The queues' state (`src/queue/queues.ts`) as `queueMerges` reads it. */
export const entriesView = (state: {
  readonly queues: ReadonlyMap<
    string,
    {
      readonly running: { readonly id: string } | null
      readonly waiting: ReadonlyArray<{ readonly id: string }>
    }
  >
  readonly entries: QueueEntriesView['entries']
}): QueueEntriesView => ({
  queues: [...state.queues.entries()].map(([repo, each]) => ({
    repo,
    running: each.running?.id,
    waiting: each.waiting.map(place => place.id)
  })),
  entries: state.entries
})

/**
 * `merge-queue`'s merges as the box queue places them: each repository's entry holding its queue
 * (its run dispatched: `gating`; before it, `preparing`; past it, its checks or landing:
 * `past-gate`, holding no box run, so not shown but named by the next) and those waiting, in
 * order. Dry gates dispatch nothing: not there. A merge's run is a release run, an urgent one's
 * urgent (its hint from its dispatch, `src/box/hints.ts`; placed as urgent before it too).
 */
export const queueMerges = (state: QueueEntriesView): ReadonlyArray<QueueMergeView> =>
  state.queues.flatMap(queue =>
    [
      ...(queue.running === undefined ? [] : [{ id: queue.running, running: true }]),
      ...queue.waiting.map(id => ({ id, running: false }))
    ].flatMap(({ id, running }): ReadonlyArray<QueueMergeView> => {
      const entry = state.entries.get(id)

      if (entry === undefined || entry.request.dry || entry.facts.mode === 'shared') return []

      const before = entry.stage === 'queued' || entry.stage === 'preparing'
      const past = running && !before && entry.stage !== 'gate'
      const dispatched = running && entry.stage === 'gate' && entry.facts.gateRun !== undefined

      return [
        {
          entry: entry.id,
          repo: entry.request.repo,
          pr: entry.request.pr,
          title: entry.facts.title,
          queuedAt: entry.enqueuedAt,
          state: past ? 'past-gate' : dispatched ? 'gating' : running ? 'preparing' : 'waiting',
          stage: entry.stage,
          gateRun: entry.facts.gateRun,
          dispatchedAt: entry.facts.dispatchedAt,
          admittedAt: entry.facts.admittedAt,
          pool: entry.facts.gatePool,
          class: entry.lane === 'urgent' ? 'urgent' : 'release',
          history:
            entry.history !== undefined && entry.history.length > 0 ? entry.history : undefined
        }
      ]
    })
  )
