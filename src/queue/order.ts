import { Data, Result, Schema } from 'effect'
import { RepoName } from '../github/types.ts'

/**
 * A repository's merge queue, as the service keeps it (one document per repository in the `Store`;
 * phase 4 runs it). One entry gates at a time (`running`); the rest wait in order. The order is the
 * array's: first in, first out, unless the owner reorders it (`merge-queue queue move`, persisted
 * here like any change) or an entry is urgent.
 *
 * - `urgent` entries form a lane at the front: an urgent entry goes behind the urgent ones already
 *   waiting, ahead of every normal one. The running entry is never interrupted.
 * - `merge-queue queue move <repo> <pr> --first` moves an entry to the front of its lane;
 *   `--after <pr>` places it right behind another waiting entry of the same lane (to cross lanes,
 *   change the lane: `--urgent`).
 * - The box's order is the minter's (`docs/adr/0002-one-box-queue.md`): this queue says which
 *   merge gates next in its repository, the minter when its run gets the machine. An urgent
 *   merge's gate reaches it as a hint (`src/box/hints.ts`), not through `boxPriority`.
 */
export const QueueLane = Schema.Literals(['urgent', 'normal'])

export type QueueLane = typeof QueueLane.Type

export const QueuedEntry = Schema.Struct({
  /** The entry's own id (its document and log in the `Store`). */
  id: Schema.String,
  pr: Schema.Int,
  lane: QueueLane,
  enqueuedAt: Schema.Number,
  /** Unused, always null: the minter's classes come from hints, not from here (ADR 0002). */
  boxPriority: Schema.NullOr(Schema.String)
})

export type QueuedEntry = typeof QueuedEntry.Type

export const RepoQueue = Schema.Struct({
  repo: RepoName,
  running: Schema.NullOr(QueuedEntry),
  waiting: Schema.Array(QueuedEntry)
})

export type RepoQueue = typeof RepoQueue.Type

/** Why a queue change was refused. */
export type QueueRefusal = Data.TaggedEnum<{
  /** The pull request already has an entry, running or waiting. */
  AlreadyQueued: { readonly pr: number }
  /** No waiting entry for the pull request (a running one cannot be moved). */
  NotWaiting: { readonly pr: number }
  /** `--after` names an entry of the other lane. */
  OtherLane: { readonly pr: number; readonly after: number }
}>

export const QueueRefusal = Data.taggedEnum<QueueRefusal>()

const isUrgent = (entry: QueuedEntry) => entry.lane === 'urgent'

/** Where an entry of `lane` joins `waiting`: behind its lane's last entry. */
const laneEnd = (waiting: ReadonlyArray<QueuedEntry>, lane: QueueLane) =>
  lane === 'urgent' ? waiting.filter(isUrgent).length : waiting.length

/** Adds `entry` behind the last of its lane. */
export const enqueue = (
  queue: RepoQueue,
  entry: QueuedEntry
): Result.Result<RepoQueue, QueueRefusal> => {
  if (queue.running?.pr === entry.pr || queue.waiting.some(waiting => waiting.pr === entry.pr)) {
    return Result.fail(QueueRefusal.AlreadyQueued({ pr: entry.pr }))
  }

  const at = laneEnd(queue.waiting, entry.lane)

  return Result.succeed({
    ...queue,
    waiting: [...queue.waiting.slice(0, at), entry, ...queue.waiting.slice(at)]
  })
}

const without = (waiting: ReadonlyArray<QueuedEntry>, pr: number) =>
  waiting.filter(entry => entry.pr !== pr)

/** Moves waiting `pr` to the front of its lane. */
export const moveFirst = (queue: RepoQueue, pr: number): Result.Result<RepoQueue, QueueRefusal> => {
  const entry = queue.waiting.find(waiting => waiting.pr === pr)

  if (entry === undefined) return Result.fail(QueueRefusal.NotWaiting({ pr }))

  const rest = without(queue.waiting, pr)
  const at = entry.lane === 'urgent' ? 0 : laneEnd(rest, 'urgent')

  return Result.succeed({ ...queue, waiting: [...rest.slice(0, at), entry, ...rest.slice(at)] })
}

/** Places waiting `pr` right behind waiting `after`, both in the same lane. */
export const moveAfter = (
  queue: RepoQueue,
  pr: number,
  after: number
): Result.Result<RepoQueue, QueueRefusal> => {
  const entry = queue.waiting.find(waiting => waiting.pr === pr)
  const anchor = queue.waiting.find(waiting => waiting.pr === after)

  if (entry === undefined) return Result.fail(QueueRefusal.NotWaiting({ pr }))

  if (anchor === undefined || pr === after)
    return Result.fail(QueueRefusal.NotWaiting({ pr: after }))

  if (entry.lane !== anchor.lane) return Result.fail(QueueRefusal.OtherLane({ pr, after }))

  const rest = without(queue.waiting, pr)
  const at = rest.findIndex(waiting => waiting.pr === after) + 1

  return Result.succeed({ ...queue, waiting: [...rest.slice(0, at), entry, ...rest.slice(at)] })
}

/** Makes waiting `pr` urgent (behind the urgent ones) or normal (at the front of the normal). */
export const setLane = (
  queue: RepoQueue,
  pr: number,
  lane: QueueLane
): Result.Result<RepoQueue, QueueRefusal> => {
  const entry = queue.waiting.find(waiting => waiting.pr === pr)

  if (entry === undefined) return Result.fail(QueueRefusal.NotWaiting({ pr }))

  const rest = without(queue.waiting, pr)
  const at = laneEnd(rest, 'urgent')

  return Result.succeed({
    ...queue,
    waiting: [...rest.slice(0, at), { ...entry, lane }, ...rest.slice(at)]
  })
}

/** The next entry starts, when none runs: the first waiting one. */
export const start = (queue: RepoQueue): RepoQueue => {
  const [next, ...rest] = queue.waiting

  return queue.running !== null || next === undefined
    ? queue
    : { ...queue, running: next, waiting: rest }
}

/** The running entry ended (`id`), so the queue can start the next. */
export const finish = (queue: RepoQueue, id: string): RepoQueue =>
  queue.running?.id === id ? { ...queue, running: null } : queue

/** Removes waiting `pr` (cancelled before it started). */
export const remove = (queue: RepoQueue, pr: number): RepoQueue => ({
  ...queue,
  waiting: without(queue.waiting, pr)
})

/** The queue's invariants: urgent entries before normal ones, each pull request once. */
export const isWellFormed = (queue: RepoQueue) => {
  const prs = [
    ...(queue.running === null ? [] : [queue.running.pr]),
    ...queue.waiting.map(entry => entry.pr)
  ]

  const firstNormal = queue.waiting.findIndex(entry => !isUrgent(entry))

  return (
    new Set(prs).size === prs.length &&
    (firstNormal === -1 || queue.waiting.slice(firstNormal).every(entry => !isUrgent(entry)))
  )
}
