import { Option } from 'effect'
import type { Types } from 'effect'
import type { CiRun, WorkflowStage } from '../api/box.ts'
import type { BoxQueue, ListenerStatus, QueueClass, QueueItem, QueueMerge } from '../api/queue.ts'
import type { QueueRun } from '../api/queue.ts'
import type { EntryEvent } from '../queue/entry.ts'
import { defaultRepoConfig } from '../gate/config.ts'
import { gatePr } from './github.ts'
import { listenerFresh, listenerRuns, listenerLeftOut, queueClassOf } from './listener.ts'
import type { ListenerQueueFile } from './listener.ts'
import type { GateFile } from './summary.ts'

/**
 * The one box queue (box `ci-runner/ci-runner.md`, § The listener): the listener's runs (its
 * `queue.json`: admitted once a job of theirs has a runner, the waiting in its order) and
 * `merge-queue`'s own merges, as `GET /api/status` serves them (`queue`). The listener orders; this
 * only shows, placing the gate runs it has not listed yet and the merges with no run yet.
 */

/**
 * How long before the listener's last write a gate run dispatched still counts as not seen: its
 * dispatch is recorded before it is sent, and GitHub offers its jobs to the listener a moment
 * later.
 */
export const unseenLag = 60_000

/**
 * A gate run the listener has not listed this long after its dispatch, never admitted: stalled. A
 * run whose jobs ask for the listener's sets is assigned to it within seconds while it runs.
 */
export const stallAfter = 10 * 60_000

/**
 * Why a gate run stalls: the listener is not running (its queue.json stale), it left the run's
 * repository out (`repo`, `why`: its sets cannot be made), or it runs and has not been offered the
 * run's jobs (`unassigned`): `served` when its queue's `repos` name the repository (or say none:
 * an older listener), so GitHub has not handed the jobs to its scale sets; else the repository is
 * not one of `CI_LISTENER_REPOS`, and no set of it exists.
 */
export type StallCause =
  | { readonly by: 'listener-stopped' }
  | { readonly by: 'left-out'; readonly repo: string; readonly why: string }
  | { readonly by: 'unassigned'; readonly repo: string; readonly served: boolean }

const keyOf = (repo: string, id: number) => `${repo}#${id}`

/**
 * Its gate runs the listener has not listed: each `unseen` (dispatched after its last write, or
 * not offered yet), or `stalled` once `stallAfter` past its dispatch, never admitted, with why
 * (`StallCause`). Only a run whose machine jobs the gate has read stalls (its `pool`: a job of it
 * asks for the listener's sets): one whose jobs are not read yet, or are all on GitHub's runners,
 * stays `unseen` (a run GitHub never gives jobs is the gate's own `queueCap` to catch). The
 * listener's runs count only while its queue is fresh (`listenerFresh`): a stopped listener's last
 * queue is no evidence, and its look is then now. A gate run that was admitted (`admittedAt`) and
 * is no longer listed has ended: none.
 *
 * It relies on a run's first box wave asking for the box at once: a gate whose first machine job
 * waited on a hosted one longer than `stallAfter` would read as stalled though nothing is wrong
 * (web's heavy jobs need only `gate-verified`, which a gate's dispatch skips at once).
 */
export const unlistedGates = (input: {
  readonly listener: Option.Option<ListenerQueueFile>
  readonly now: number
  readonly merges: ReadonlyArray<QueueMergeView>
}) => {
  const running = listenerFresh(input.listener, input.now)
  const listener = running ? input.listener : Option.none<ListenerQueueFile>()
  const listed = new Set(listenerRuns(listener).map(run => keyOf(run.repo, run.id)))

  // The listener's look: its last write while it runs; stopped, now.
  const asOf = Option.match(listener, { onNone: () => input.now, onSome: found => found.at * 1000 })

  return input.merges.flatMap(merge => {
    const run = merge.gateRun

    if (merge.state !== 'gating' || run === undefined || listed.has(keyOf(merge.repo, run))) {
      return []
    }

    const dispatchedAt = merge.dispatchedAt ?? -Infinity

    // Admitted once, and no longer listed: it ended (the gate sees that at its next read).
    if (merge.admittedAt !== undefined && dispatchedAt < asOf - unseenLag) return []

    const stalled =
      merge.pool !== undefined &&
      merge.admittedAt === undefined &&
      asOf - dispatchedAt >= stallAfter

    const state = stalled ? ('stalled' as const) : ('unseen' as const)
    const leftOut = listenerLeftOut(input.listener, merge.repo, input.now)

    const served = Option.match(listener, {
      onNone: () => true,
      onSome: found => found.repos === undefined || found.repos.includes(merge.repo)
    })

    const cause: StallCause = !running
      ? { by: 'listener-stopped' }
      : Option.isSome(leftOut)
        ? { by: 'left-out', repo: merge.repo, why: leftOut.value }
        : { by: 'unassigned', repo: merge.repo, served }

    return [{ merge, run, cause, state }]
  })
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
  /** When its gate run's first heavy box job started (the box admitted it); none before. */
  readonly admittedAt?: number | undefined
  /**
   * Where its gate run's machine jobs ask to run, from their labels (`poolOf`): the listener's sets
   * (`minter` in an entry stored before ci 0.1.5); none until the gate read a job of it on one
   * (then it never stalls: it may run on GitHub's runners alone).
   */
  readonly pool?: 'listener' | 'minter' | undefined
  /** The class its gate run takes. */
  readonly class: QueueClass
  /** What happened to it (the entry's history), oldest first; none when nothing is kept. */
  readonly history: ReadonlyArray<EntryEvent> | undefined
  /** Its gate workflow's stages at the base's tip (`BoxStatus.gateStages`); none until read. */
  readonly stages?: ReadonlyArray<WorkflowStage> | undefined
}

/** The classes, highest first: where an item goes among the waiting. */
const classOrder: ReadonlyArray<QueueClass> = ['urgent', 'release', 'other']

/** A class's rank (0 the highest); one not known after them. */
const rankOf = (value: QueueClass) => {
  const at = classOrder.indexOf(value)

  return at === -1 ? classOrder.length : at
}

type Unpositioned<T> = Omit<T, 'position'>

/** What a run item starts from: the listener's word, or a gate run's own. */
type RunBasis = {
  readonly repo: string
  readonly id: number
  readonly lane: 'full' | 'light'
  readonly class: QueueClass
  readonly jobs: QueueRun['jobs']
  readonly branch?: string | undefined
  readonly event?: QueueRun['event'] | undefined
}

/**
 * The queue: the listener's admitted runs, then its waiting ones in its order with the gate runs
 * `merge-queue` dispatched that it has not listed yet (`unseen`, `stalled`) and then the merges
 * that have no run yet, each placed after the last waiting item its class ranks at or above. Each
 * run carries what the box summary knows of it (`runs`: its title, pull request, workflow); one the
 * summary has not read yet has its URL and the listener's fields only. None where the listener
 * never wrote its queue.
 */
export const boxQueue = (input: {
  readonly listener: Option.Option<ListenerQueueFile>
  readonly now: number
  readonly runs: ReadonlyArray<CiRun>
  readonly merges: ReadonlyArray<QueueMergeView>
}): Option.Option<BoxQueue> => {
  const { now, runs, merges } = input
  const lastQueue = input.listener

  if (Option.isNone(lastQueue)) return Option.none()

  // The listener's runs while it runs (its queue fresh); a stopped one's are no longer shown.
  const listener = listenerFresh(lastQueue, now) ? lastQueue : Option.none<ListenerQueueFile>()
  const known = new Map(runs.map(run => [keyOf(run.repo, run.id), run]))
  const gating = merges.filter(merge => merge.state === 'gating')

  const runItem = (basis: RunBasis, state: QueueRun['state']): Unpositioned<QueueRun> => {
    const read = known.get(keyOf(basis.repo, basis.id))
    const branch = basis.branch ?? read?.branch ?? ''
    const pr = gatePr(branch) ?? read?.pr
    const merge = gating.find(each => each.repo === basis.repo && each.gateRun === basis.id)
    const title = merge?.title ?? read?.title

    const item: Types.Mutable<Unpositioned<QueueRun>> = {
      kind: 'run',
      state,
      repo: basis.repo,
      id: basis.id,
      url: read?.url ?? `https://github.com/${basis.repo}/actions/runs/${basis.id}`,
      lane: basis.lane,
      class: basis.class,
      event: basis.event ?? read?.event ?? 'other',
      branch,
      jobs: basis.jobs
    }

    if (pr !== undefined) item.pr = pr

    if (title !== undefined) item.title = title

    if (read?.startedAt !== undefined) item.startedAt = read.startedAt

    if (read?.runningSince !== undefined) item.runningSince = read.runningSince

    if (read?.status !== undefined) item.status = read.status

    if (read?.conclusion !== undefined) item.conclusion = read.conclusion

    if (read?.workflow !== undefined) item.workflow = read.workflow

    if (read?.stages !== undefined) item.stages = read.stages

    if (merge !== undefined) item.entry = merge.entry

    if (merge?.history !== undefined) item.history = merge.history

    return item
  }

  const fromListener = listenerRuns(listener).map(run => {
    const merge = gating.find(each => each.repo === run.repo && each.gateRun === run.id)

    return runItem(
      {
        repo: run.repo,
        id: run.id,
        lane: run.lane,
        class: merge?.class ?? queueClassOf(run),
        jobs: run.jobs
      },
      run.state
    )
  })

  // Its gate runs the listener has not listed: unseen, or stalled (`unlistedGates`).
  const unseen = unlistedGates({ listener: lastQueue, now, merges }).map(({ merge, run, state }) =>
    runItem(
      {
        repo: merge.repo,
        id: run,
        lane: 'full',
        class: merge.class,
        jobs: known.get(keyOf(merge.repo, run))?.jobs ?? [],
        branch: `gate/pr-${merge.pr}`,
        event: 'gate'
      },
      state
    )
  )

  const waiting: Array<Unpositioned<QueueRun> | Unpositioned<QueueMerge>> = fromListener.filter(
    run => run.state === 'waiting'
  )

  // An item where its class puts it among the waiting: after the last one its class ranks at or
  // above (it would start after all of them).
  const place = (item: Unpositioned<QueueRun> | Unpositioned<QueueMerge>) => {
    const after = waiting.findLastIndex(each => rankOf(each.class) <= rankOf(item.class))

    waiting.splice(after + 1, 0, item)
  }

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

  const admitted = fromListener.filter(run => run.state === 'admitted')

  const items = [...admitted, ...waiting].map((item, at): QueueItem => ({
    ...item,
    position: at + 1
  }))

  // The repositories it left out, while it runs (a stopped one's say nothing now).
  const skipped = Option.match(listener, { onNone: () => [], onSome: found => found.skipped ?? [] })

  const status: Types.Mutable<ListenerStatus> = {
    state: Option.isSome(listener) ? 'running' : 'stopped',
    at: lastQueue.value.at * 1000
  }

  if (skipped.length > 0) status.skipped = skipped.map(({ repo, why }) => ({ repo, why }))

  return Option.some<BoxQueue>({ listener: status, items })
}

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
 * order. Dry gates dispatch nothing: not there. A merge's run is a release run, an urgent merge's
 * (`merge-queue`'s urgent lane) urgent.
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
