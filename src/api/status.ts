import { Schema } from 'effect'
import { BoxSummary } from './box.ts'
import { BoxQueue } from './queue.ts'
import { DeployWatch, EntryEvent } from '../queue/entry.ts'
import { GateOutcome, GateStage } from '../gate/model.ts'
import { QueueLane } from '../queue/order.ts'

/**
 * `GET /api/status`, the service's whole state for Panel and `merge-queue status`. Its queues are
 * `repo` and `entries`, each entry the fields Panel reads (its `QueueEntry`, in its wire.ts, copied
 * as `src/api/testing/panel-wire.ts`) and `merge-queue`'s own beside them (a client keeps what it
 * knows), then tm.sh's entries while it still gates; `box` is the box's CI (`src/api/box.ts`);
 * `queue` the one box queue (`src/api/queue.ts`).
 */

/** Panel's stages: waiting for the gate, gating, merged, the deploy run watched, its smoke. */
export const ViewStage = Schema.Literals(['waiting', 'gate', 'merged', 'deploy', 'smoke'])

export type ViewStage = typeof ViewStage.Type

/** Panel's outcomes: still going, passed (merged, deployed), failed at its stage, or stopped. */
export const ViewOutcome = Schema.Literals(['active', 'passed', 'failed', 'stopped'])

export type ViewOutcome = typeof ViewOutcome.Type

/** Where an entry is in its queue, as `merge-queue` keeps it. */
export const EntryStateName = Schema.Literals(['waiting', 'running', 'ended', 'cancelled'])

export const StatusEntry = Schema.Struct({
  // Panel's `GateEntry`.
  pr: Schema.Int,
  title: Schema.optionalKey(Schema.String),
  stage: ViewStage,
  outcome: ViewOutcome,
  /** What failed, or what the gate last said. */
  detail: Schema.optionalKey(Schema.String),
  /** When the entry was queued, epoch ms. */
  startedAt: Schema.Number,
  /** When its stage began, epoch ms. */
  stageAt: Schema.Number,
  updatedAt: Schema.Number,
  dry: Schema.Boolean,
  gateRun: Schema.optionalKey(Schema.Int),
  deployRun: Schema.optionalKey(Schema.Int),
  // `merge-queue`'s own.
  id: Schema.String,
  repo: Schema.String,
  source: Schema.Literal('merge-queue'),
  head: Schema.String,
  lane: QueueLane,
  /** Its place among the waiting entries (1 is next), while it waits. */
  position: Schema.optionalKey(Schema.Int),
  state: EntryStateName,
  /** The gate's own stage (`preparing`, `gate`, `checks`, `landing`…). */
  gateStage: GateStage,
  /** How the gate ended, once it did. */
  result: Schema.optionalKey(GateOutcome),
  deploy: Schema.optionalKey(DeployWatch),
  /**
   * What happened to it, oldest first, capped: how it was queued (`queued (normal) again after
   * failed at gate: …`), its turn, its gate run, a restart, a move, a cancel, its end.
   */
  history: Schema.optionalKey(Schema.Array(EntryEvent)),
  /**
   * The checks the base's rules require beyond the gate's own (`src/gate/required.ts`), each with
   * its state on the head when last read (`success`, `pending`, `failure`, `missing`); absent when
   * none is required.
   */
  requiredChecks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        state: Schema.String,
        detail: Schema.optionalKey(Schema.String)
      })
    )
  )
})

export type StatusEntry = typeof StatusEntry.Type

/**
 * A pull request tm.sh is gating or gated (its status file), shown beside `merge-queue`'s entries
 * until tm.sh is retired: Panel's `GateEntry` fields, with its source, repository and head.
 */
export const TmEntry = Schema.Struct({
  pr: Schema.Int,
  title: Schema.optionalKey(Schema.String),
  stage: ViewStage,
  outcome: ViewOutcome,
  detail: Schema.optionalKey(Schema.String),
  startedAt: Schema.Number,
  stageAt: Schema.Number,
  updatedAt: Schema.Number,
  dry: Schema.Boolean,
  gateRun: Schema.optionalKey(Schema.Int),
  deployRun: Schema.optionalKey(Schema.Int),
  source: Schema.Literal('tm.sh'),
  repo: Schema.String,
  head: Schema.String
})

export type TmEntry = typeof TmEntry.Type

/** Whether a queue's entry is `merge-queue`'s own (not tm.sh's). */
export const isQueueEntry = (entry: StatusEntry | TmEntry): entry is StatusEntry =>
  entry.source === 'merge-queue'

/**
 * A repository's queue: the entry gating, those waiting in order, the merged ones whose deploy is
 * watched, then those that ended in the last hour, newest first.
 */
export const StatusQueue = Schema.Struct({
  repo: Schema.String,
  /** `merge-queue`'s entries, then tm.sh's (`source` tells them apart). */
  entries: Schema.Array(Schema.Union([StatusEntry, TmEntry]))
})

export type StatusQueue = typeof StatusQueue.Type

/**
 * `merge-queue`'s GitHub use this hour: its own count and budget, GitHub's remaining quota, any
 * hold.
 */
export const GitHubStatus = Schema.Struct({
  used: Schema.Int,
  budget: Schema.Int,
  remaining: Schema.optionalKey(Schema.Int),
  blockedUntil: Schema.optionalKey(Schema.Number)
})

export type GitHubStatus = typeof GitHubStatus.Type

export const Status = Schema.Struct({
  version: Schema.String,
  /** When it was read, epoch ms. */
  updatedAt: Schema.Number,
  github: GitHubStatus,
  queues: Schema.Array(StatusQueue),
  /** The box's CI; absent where no runner is installed. */
  box: Schema.optionalKey(BoxSummary),
  /**
   * The one box queue (the listener's order, `merge-queue`'s merges placed in it):
   * `src/api/queue.ts`. Absent where the listener never wrote its queue. `box.running` and
   * `box.waiting` stay while clients move to it.
   */
  queue: Schema.optionalKey(BoxQueue)
})

export type Status = typeof Status.Type
