import { Schema } from 'effect'
import { EntryEvent } from '../queue/entry.ts'
import { CiClass, CiEvent, CiJob, WorkflowStage } from './box.ts'

/**
 * The one box queue as `GET /api/status` serves it (`queue`): the listener's runs (its
 * `queue.json`), admitted then waiting in its order, `merge-queue`'s gate runs it has not listed
 * yet and its merges not yet dispatched placed where their class puts them. Optional fields are
 * left out when unknown, never null.
 */

/**
 * A priority class: `urgent` (a merge in `merge-queue`'s urgent lane), `release` (a gate run),
 * `other` (the rest); shown as given.
 */
export const QueueClass = Schema.String

export type QueueClass = typeof QueueClass.Type

/**
 * Where a run is: holding the box (`admitted`: a job of it has a runner), waiting for a runner in
 * the listener's order (`waiting`), a gate run `merge-queue` dispatched that the listener has not
 * listed yet (`unseen`), or one still not admitted ten minutes after its dispatch (`stalled`;
 * `merge-queue log <id>` says why and what to do).
 */
export const QueueRunState = Schema.Literals(['admitted', 'waiting', 'unseen', 'stalled'])

export type QueueRunState = typeof QueueRunState.Type

/** A run on the box, or a gate run on its way there. */
export const QueueRun = Schema.Struct({
  kind: Schema.Literal('run'),
  /**
   * Its place in the queue, from 1 (the admitted first), across both lanes: the listener budgets
   * each class on its own, so a light run may go before a full one ahead of it.
   */
  position: Schema.Int,
  state: QueueRunState,
  repo: Schema.String,
  id: Schema.Number,
  url: Schema.String,
  /** Light when every job of it on the box is a light one, else full. */
  lane: CiClass,
  class: QueueClass,
  event: CiEvent,
  branch: Schema.String,
  /** Its pull request: a pull request's run, or the merge gate's (`gate/pr-<N>`). */
  pr: Schema.optionalKey(Schema.Number),
  /** The pull request's title (the gate's), else GitHub's for the run; absent until read. */
  title: Schema.optionalKey(Schema.String),
  /** When it started on GitHub, epoch ms. */
  startedAt: Schema.optionalKey(Schema.Number),
  /** When its first job on the box started, epoch ms; absent while none has. */
  runningSince: Schema.optionalKey(Schema.Number),
  /** Its jobs on the box, once read (none while it waits). */
  jobs: Schema.Array(CiJob),
  /** GitHub's word on the run (`queued`, `in_progress`, `completed`…); absent until read. */
  status: Schema.optionalKey(Schema.String),
  /** How it ended once `completed` (`success`, `failure`, `cancelled`…); absent before. */
  conclusion: Schema.optionalKey(Schema.String),
  /** Its workflow's name (`verify`); absent until read. */
  workflow: Schema.optionalKey(Schema.String),
  /**
   * Every job of its workflow, in the file's order (read at the run's commit): what a waiting run
   * will run. Absent until read, or when the file cannot be. A stage with no matching job once the
   * run completed did not run (an `if:` kept it out); a `uses:` job's own jobs are not listed
   * (`WorkflowStage`).
   */
  stages: Schema.optionalKey(Schema.Array(WorkflowStage)),
  /** The `merge-queue` entry whose gate run it is. */
  entry: Schema.optionalKey(Schema.String),
  /** That entry's history (`StatusEntry`'s), oldest first, capped. */
  history: Schema.optionalKey(Schema.Array(EntryEvent))
})

export type QueueRun = typeof QueueRun.Type

/**
 * A merge `merge-queue` holds that has no run yet: it waits for the gate before it in its
 * repository (merges land one at a time: a gate builds on the last one's tip), or prepares its own.
 * Placed where its class (release) puts its run once dispatched.
 */
export const QueueMerge = Schema.Struct({
  kind: Schema.Literal('merge'),
  /** As a run's: across both lanes. */
  position: Schema.Int,
  state: Schema.Literals(['waiting', 'preparing']),
  repo: Schema.String,
  pr: Schema.Number,
  title: Schema.optionalKey(Schema.String),
  /** The `merge-queue` entry. */
  entry: Schema.String,
  class: QueueClass,
  lane: CiClass,
  /** When it was queued, epoch ms. */
  queuedAt: Schema.Number,
  /**
   * What it waits for: `waits for #848's gate in acme/web`, `waits for #848 (landing) in
   * acme/web` (that one past its gate), `next in acme/web's merge queue`, `preparing its gate`.
   */
  detail: Schema.String,
  /**
   * What its gate run will run: the jobs of its repository's gate workflow (`verify.yml`) at the
   * base branch's tip, as `QueueRun`'s stages. Absent until read, or when the file cannot be.
   */
  stages: Schema.optionalKey(Schema.Array(WorkflowStage)),
  /** The entry's history (`StatusEntry`'s), oldest first, capped. */
  history: Schema.optionalKey(Schema.Array(EntryEvent))
})

export type QueueMerge = typeof QueueMerge.Type

export const QueueItem = Schema.Union([QueueRun, QueueMerge])

export type QueueItem = typeof QueueItem.Type

/**
 * The box's scale-set listener: `running` while its queue.json is fresh (written within a minute;
 * it writes at least every 10 s), else `stopped` (its runs no longer shown: their gates go
 * `unseen`, then `stalled`); `at`, its queue's last write, epoch ms.
 */
export const ListenerStatus = Schema.Struct({
  state: Schema.Literals(['running', 'stopped']),
  at: Schema.Number,
  /**
   * The repositories the running listener left out (their scale sets cannot be made: not in the
   * App's installation, GitHub down for them), each with why (its error); absent when none. Their
   * runs wait queued on GitHub, their gates stall on the listener.
   */
  skipped: Schema.optionalKey(
    Schema.Array(Schema.Struct({ repo: Schema.String, why: Schema.String }))
  )
})

export type ListenerStatus = typeof ListenerStatus.Type

export const BoxQueue = Schema.Struct({
  /** The listener, where one runs (its queue.json there at all); absent elsewhere. */
  listener: Schema.optionalKey(ListenerStatus),
  /** Admitted, then waiting (unseen gate runs and merges placed among them). */
  items: Schema.Array(QueueItem)
})

export type BoxQueue = typeof BoxQueue.Type
