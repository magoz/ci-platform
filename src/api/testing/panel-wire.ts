import { Array as Arr, Option, Schema, SchemaGetter } from 'effect'

// Consumer contract: tolerate new fields and isolate unreadable entries.
/** The view's stages: waiting for the gate, gating, merged, the deploy run watched, its smoke. */
export const ViewStage = Schema.Literals(['waiting', 'gate', 'merged', 'deploy', 'smoke'])

export type ViewStage = typeof ViewStage.Type

/** The view's outcomes: still going, passed (merged, deployed), failed at its stage, or stopped. */
export const ViewOutcome = Schema.Literals(['active', 'passed', 'failed', 'stopped'])

export type ViewOutcome = typeof ViewOutcome.Type

/**
 * Where an entry is in its queue: `waiting`, `running`, `ended`, `cancelled`, or one Panel does not
 * know (read from its gate's stage and outcome).
 */
export const EntryStateName = Schema.String

/**
 * The gate's own stage: `queued`, `preparing`, `gate`, `checks`, `required` (waiting for the base's
 * other required checks, merge-queue#38), `landing`, `merged`, `deploy`, `done`, or one Panel does
 * not know (read from the view's stage and outcome).
 */
export const GateStage = Schema.String

/**
 * Why a request was not gated (`MERGE_CONFLICT`, `REQUIRED_CHECK_FAILED`…; one Panel does not know
 * in its own words).
 */
export const RefusalReason = Schema.String

/** How a gate ended (a merge's verification and a dry run's facts left out). */
export const GateOutcome = Schema.TaggedUnion({
  Merged: { sha: Schema.String, gateRun: Schema.Int },
  DryPassed: {},
  Refused: { reason: RefusalReason, detail: Schema.String },
  Failed: { stage: GateStage, detail: Schema.String }
})

export type GateOutcome = typeof GateOutcome.Type

/** How a merged entry's deploy went. */
export const DeployOutcome = Schema.Struct({
  run: Schema.NullOr(Schema.Int),
  conclusion: Schema.String,
  smoke: Schema.String,
  detail: Schema.String
})

export type DeployOutcome = typeof DeployOutcome.Type

/** A merged entry's deploy watch: watching `main`'s push run, or watched, with how it went. */
export const DeployWatch = Schema.TaggedUnion({
  Watching: { since: Schema.Number, run: Schema.NullOr(Schema.Int) },
  Watched: { endedAt: Schema.Number, outcome: DeployOutcome }
})

export type DeployWatch = typeof DeployWatch.Type

/**
 * One event of an entry's history: `queued (normal) again after failed at gate: …`, `its turn:
 * gating`, `gate run 48161925457`, `merged as abc1234`… (epoch ms, its words).
 */
export const EntryEvent = Schema.Struct({ at: Schema.Number, what: Schema.String })

export type EntryEvent = typeof EntryEvent.Type

/**
 * An optional extra (a run's workflow and stages, an entry's history: what Panel only shows), read
 * leniently: a value `schema` cannot read is taken as absent, its item kept. `schema` may hold
 * lenient extras itself (the listener's `skipped`): what it read is kept as read.
 */
const lenient = <A, I>(schema: Schema.Codec<A, I>) => {
  const read = Schema.decodeUnknownOption(schema)

  return Schema.optionalKey(
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.toType(Schema.UndefinedOr(schema)), {
        decode: SchemaGetter.transform(value => Option.getOrUndefined(read(value))),
        encode: SchemaGetter.transform(value => value)
      })
    )
  )
}

/** Capped history, oldest first: the first event followed by the most recent ones. */
const History = lenient(Schema.Array(EntryEvent))

/** A check the base's rules require, and its state on the head. */
export const RequiredCheck = Schema.Struct({ name: Schema.String, state: Schema.String })

export type RequiredCheck = typeof RequiredCheck.Type

/** The fields `merge-queue`'s entries and tm.sh's share. */
const viewFields = {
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
  repo: Schema.String
}

/** One of `merge-queue`'s own entries. */
export const QueueEntry = Schema.Struct({
  ...viewFields,
  id: Schema.String,
  source: Schema.Literal('merge-queue'),
  /** Its place among the waiting entries (1 is next), while it waits. */
  position: Schema.optionalKey(Schema.Int),
  state: EntryStateName,
  gateStage: GateStage,
  result: Schema.optionalKey(GateOutcome),
  deploy: Schema.optionalKey(DeployWatch),
  history: History,
  /**
   * The checks the base's rules require beyond the gate's own (merge-queue#38), each with its state
   * on the head when last read (`success`, `pending`, `failure`, `missing`, or another); absent
   * when
   * none is required. Read leniently: a malformed list is absent, its entry kept.
   */
  requiredChecks: lenient(Schema.Array(RequiredCheck))
})

export type QueueEntry = typeof QueueEntry.Type

/** A pull request tm.sh is gating or gated, until tm.sh is retired. */
export const TmEntry = Schema.Struct({ ...viewFields, source: Schema.Literal('tm.sh') })

export type TmEntry = typeof TmEntry.Type

export type StatusEntry = QueueEntry | TmEntry

/**
 * A repository's queue: the entry gating, those waiting in order, the merged ones whose deploy is
 * watched, then those that ended in the last hour, newest first.
 */
export const StatusQueue = Schema.Struct({
  repo: Schema.String,
  entries: Schema.Array(Schema.Union([QueueEntry, TmEntry]))
})

export type StatusQueue = typeof StatusQueue.Type

/**
 * A job of a run on the box: `queued`, `running`, `success`, `failure`, `cancelled`, `skipped`,
 * or a
 * state Panel does not know (shown as finished).
 */
export const BoxJob = Schema.Struct({ name: Schema.String, state: Schema.String })

export type BoxJob = typeof BoxJob.Type

/**
 * A job its workflow file declares (read at the run's commit): `name` its own (`unit (…)`, an
 * expression left as `…`), else its id; a `uses:` job is one stage (GitHub names the called jobs
 * `<caller> / <job>`).
 */
export const WorkflowStage = Schema.Struct({
  job: Schema.String,
  name: Schema.String,
  needs: Schema.optionalKey(Schema.Array(Schema.String))
})

export type WorkflowStage = typeof WorkflowStage.Type

/** What started a run: `pull_request`, `push`, `gate`, `dispatch`, `other`, or another. */
export const BoxEvent = Schema.String

/** The latest box run that failed. */
export const BoxFailure = Schema.Struct({
  repo: Schema.String,
  id: Schema.Number,
  url: Schema.String,
  event: BoxEvent,
  branch: Schema.String,
  pr: Schema.optionalKey(Schema.Number),
  title: Schema.String,
  /** When it ended, epoch ms. */
  at: Schema.Number,
  job: Schema.optionalKey(Schema.String),
  step: Schema.optionalKey(Schema.String),
  test: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String)
})

export type BoxFailure = typeof BoxFailure.Type

/** Used out of a cap. */
export const BoxCount = Schema.Struct({ used: Schema.Number, cap: Schema.Number })

/**
 * The box's scale-set listener's classes against their budgets, while it runs (merge-queue#36):
 * heavy (gate and normal runs together) and its gate reserve (normal runs at most heavy's budget
 * less it), light, tail.
 */
export const ListenerBudgets = Schema.Struct({
  heavy: BoxCount,
  reserve: Schema.Number,
  light: BoxCount,
  tail: BoxCount
})

export type ListenerBudgets = typeof ListenerBudgets.Type

/**
 * The box's slots running a job; the minter's full and light runs admitted, each of its cap (zero
 * caps once every slot is the listener's; optional, as the minter goes); the listener's budgets,
 * read leniently (a malformed one is absent).
 */
export const BoxCounts = Schema.Struct({
  slots: BoxCount,
  full: Schema.optionalKey(BoxCount),
  light: Schema.optionalKey(BoxCount),
  listener: lenient(ListenerBudgets)
})

export type BoxCounts = typeof BoxCounts.Type

/** The minter's lane: `full` or `light` runs, each admitted up to its own cap (or another). */
export const Lane = Schema.String

/**
 * A run in the box's queue: holding the box (`admitted`), waiting in the minter's order
 * (`waiting`), a gate run the minter has not listed yet (`unseen`, placed among the waiting), or
 * one whose jobs took no runner (`skipped`).
 */
export const QueueRun = Schema.Struct({
  kind: Schema.Literal('run'),
  /** Its place in the queue, from 1, across both lanes. */
  position: Schema.Int,
  /** `admitted`, `skipped`, else waiting (`waiting`, `unseen`, or one Panel does not know). */
  state: Schema.String,
  repo: Schema.String,
  id: Schema.Number,
  url: Schema.String,
  lane: Lane,
  event: BoxEvent,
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
  jobs: Schema.Array(BoxJob),
  /** GitHub's word on it (`queued`, `in_progress`, `completed`…); absent until read. */
  status: lenient(Schema.String),
  /** How it ended once `completed` (`success`, `failure`, `cancelled`…); absent before. */
  conclusion: lenient(Schema.String),
  /** Its workflow's name (`verify`, `dev-smoke`); absent until read. */
  workflow: lenient(Schema.String),
  /** Every job its workflow file declares, in the file's order; absent until read. */
  stages: lenient(Schema.Array(WorkflowStage)),
  /** The `merge-queue` entry whose gate run it is. */
  entry: Schema.optionalKey(Schema.String),
  /** That entry's history. */
  history: History
})

export type QueueRun = typeof QueueRun.Type

/**
 * A merge with no run yet, placed where its gate run will go: waiting for the gate before it in its
 * repository (`waits for #848's gate in acme/web`, `waits for #849 (landing) in acme/web`,
 * `next in acme/web's merge queue`), or preparing its own (`preparing its gate`).
 */
export const QueueMerge = Schema.Struct({
  kind: Schema.Literal('merge'),
  position: Schema.Int,
  /** `preparing`, else waiting (`waiting`, or one Panel does not know). */
  state: Schema.String,
  repo: Schema.String,
  pr: Schema.Number,
  title: Schema.optionalKey(Schema.String),
  /** The `merge-queue` entry. */
  entry: Schema.String,
  /** When it was queued, epoch ms. */
  queuedAt: Schema.Number,
  detail: Schema.String,
  /** What its gate run will run: its repository's gate workflow at the base's tip, once read. */
  stages: lenient(Schema.Array(WorkflowStage)),
  history: History
})

export type QueueMerge = typeof QueueMerge.Type

export const QueueItem = Schema.Union([QueueRun, QueueMerge])

export type QueueItem = typeof QueueItem.Type

/**
 * The box's scale-set listener: its state (`running`, `stopped`, or another), its last write and,
 * while it runs, the repositories it left out and why (merge-queue#32; read leniently on its own,
 * so a malformed list never hides the state).
 */
export const Listener = Schema.Struct({
  state: Schema.String,
  at: Schema.Number,
  skipped: lenient(Schema.Array(Schema.Struct({ repo: Schema.String, why: Schema.String })))
})

export type Listener = typeof Listener.Type

/**
 * `GET /api/status` as it arrives: the shape around the items, each item still unread. Its priority
 * classes (`order`, an item's `class`) are not read: the list keeps the queue's order.
 */
export const StatusWire = Schema.Struct({
  version: Schema.String,
  /** When it was read, epoch ms. */
  updatedAt: Schema.Number,
  /** Each repository's merges: the one gating, those waiting, those that ended in the last hour. */
  queues: Schema.Array(
    Schema.Struct({ repo: Schema.String, entries: Schema.Array(Schema.Unknown) })
  ),
  /** The box now; absent where no minter runs. Its `running` and `waiting` are `queue`'s now. */
  box: Schema.optionalKey(
    Schema.Struct({
      latestFailure: Schema.optionalKey(Schema.Unknown),
      box: BoxCounts
    })
  ),
  /**
   * The one box queue (magoz/ci `src/api/queue.ts` at a69cc03): the minter's order as of
   * its last poll (`asOf`), `merge-queue`'s merges with no run yet placed in it; absent where no
   * minter runs.
   */
  queue: Schema.optionalKey(
    Schema.Struct({
      asOf: Schema.optionalKey(Schema.Number),
      /**
       * The minter: `polling`, `busy` (every slot busy, no poll runs), `no-slots` (every slot the
       * listener's, merge-queue#36), `stopped`, or another.
       */
      minter: Schema.optionalKey(Schema.String),
      /**
       * The box's scale-set listener, where one runs (merge-queue#29): `running` while its queue is
       * under a minute old, else `stopped` (runs hidden, gates stalled), or another;
       * `at`, its queue's last write, epoch ms. Read leniently: a malformed one is absent.
       */
      listener: lenient(Listener),
      /** Admitted, then waiting (unseen runs and merges among them), then skipped. */
      items: Schema.Array(Schema.Unknown)
    })
  )
})

export type StatusWire = typeof StatusWire.Type

/** `GET /api/status` read: every item Panel could read, and how many it left out. */
export type Status = {
  readonly version: string
  readonly updatedAt: number
  readonly queues: ReadonlyArray<{
    readonly repo: string
    readonly entries: ReadonlyArray<StatusEntry>
  }>
  /** Absent where no minter runs. */
  readonly box?:
    | { readonly box: BoxCounts; readonly latestFailure?: BoxFailure | undefined }
    | undefined
  /** Absent where no minter runs. */
  readonly queue?:
    | {
        readonly asOf?: number | undefined
        readonly minter?: string | undefined
        readonly listener?: Listener | undefined
        readonly items: ReadonlyArray<QueueItem>
      }
    | undefined
  /** Entries, queue items and the latest failure left out: Panel could not read them. */
  readonly unreadable: number
}

/** Each value read on its own by `schema`: those read, and how many could not be. */
const readEach = <A>(
  values: StatusWire['queues'][number]['entries'],
  schema: Schema.Decoder<A>
) => {
  const decode = Schema.decodeUnknownOption(schema)
  const results = values.map(value => decode(value))
  const ok = Arr.getSomes(results)

  return { ok, failed: results.length - ok.length }
}

const AnyEntry = Schema.Union([QueueEntry, TmEntry])

/** Each entry, queue item and the latest failure read on its own; those that fail left out. */
export const readStatus = (wire: StatusWire): Status => {
  const queues = wire.queues.map(queue => ({
    repo: queue.repo,
    ...readEach(queue.entries, AnyEntry)
  }))

  const failure = readEach(
    wire.box?.latestFailure === undefined ? [] : [wire.box.latestFailure],
    BoxFailure
  )

  const items = readEach(wire.queue?.items ?? [], QueueItem)

  return {
    version: wire.version,
    updatedAt: wire.updatedAt,
    queues: queues.map(queue => ({ repo: queue.repo, entries: queue.ok })),
    box: wire.box === undefined ? undefined : { box: wire.box.box, latestFailure: failure.ok[0] },
    queue:
      wire.queue === undefined
        ? undefined
        : {
            asOf: wire.queue.asOf,
            minter: wire.queue.minter,
            listener: wire.queue.listener,
            items: items.ok
          },
    unreadable:
      queues.reduce((total, queue) => total + queue.failed, 0) + failure.failed + items.failed
  }
}
