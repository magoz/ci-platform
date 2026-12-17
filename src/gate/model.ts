import { Schema } from 'effect'
import { Sha } from '../github/types.ts'

/** Where a gate is: one stage at a time, in this order. */
export const GateStage = Schema.Literals([
  'queued',
  'preparing',
  'gate',
  'checks',
  'required',
  'landing',
  'merged',
  'deploy',
  'done'
])

export type GateStage = typeof GateStage.Type

/**
 * What a gate has done so far, each fact written once it holds, so a restarted service resumes
 * where the gate was (a dispatched run is waited for again, never dispatched twice).
 */
export const GateFacts = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(['exclusive', 'shared'])),
  /** The pull request's title, as the gate read it (for the status). */
  title: Schema.optionalKey(Schema.String),
  /** The base branch's tip the merge was built on. */
  base: Schema.optionalKey(Sha),
  /** The exact merge (`--no-ff` of the head into the base), pushed to `gate/pr-<N>`. */
  merge: Schema.optionalKey(Sha),
  /**
   * When the gate dispatched its verify run (epoch ms), recorded before the dispatch: a gate that
   * stops between the two finds the run by its branch and merge before it ever dispatches again.
   */
  dispatchedAt: Schema.optionalKey(Schema.Number),
  /**
   * The workflow dispatched, with the intent: what the run is looked up by (with the merge) when
   * the gate ends before it knew the run's id, even one that never got as far as its config.
   */
  gateWorkflow: Schema.optionalKey(Schema.String),
  /**
   * The branch the gate merges into (its config's `base`), recorded with the workflow: where the
   * box queue reads the next merge's gate workflow from (`gateFileOf`).
   */
  gateBase: Schema.optionalKey(Schema.String),
  /**
   * The inputs the gate run was dispatched with (its workflow's, and the quarantine list's), fixed
   * before the first dispatch: a dispatch tried again, or after a restart, sends the same.
   */
  dispatchInputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /**
   * The quarantine list the gate run applies (`src/gate/quarantine.ts`): its run, the trusted
   * commit that landed it and how many tests it names; or why none (`note`).
   */
  quarantine: Schema.optionalKey(
    Schema.Struct({
      applied: Schema.Boolean,
      tests: Schema.Number,
      run: Schema.optionalKey(Schema.Int),
      commit: Schema.optionalKey(Schema.String),
      note: Schema.optionalKey(Schema.String)
    })
  ),
  /** GitHub refused the dispatch (a 422, a 404): no run to look for. */
  dispatchRefused: Schema.optionalKey(Schema.Boolean),
  /** The verify run dispatched on the gate branch. */
  gateRun: Schema.optionalKey(Schema.Int),
  /** How the gate run ended, once it was seen to end (`success`, `failure`, `cancelled`…). */
  gateConclusion: Schema.optionalKey(Schema.String),
  /** When the gate run's first full job started (the machine admitted it). */
  admittedAt: Schema.optionalKey(Schema.Number),
  /**
   * Where the gate run's machine jobs ask to run, from their labels (`poolOf`): the box's listener
   * (its scale sets); absent until a job of it names one. `minter` (the retired minter's labels)
   * only in entries stored before ci 0.1.5, kept so they still read.
   */
  gatePool: Schema.optionalKey(Schema.Literals(['listener', 'minter'])),
  /**
   * The checks the base's rules require beyond the gate's own (its `requiredJobs`' statuses and its
   * review status: `src/gate/required.ts`), each with the app that must report it (or any) and its
   * state on the head when last read: read before the gate run, waited for before the landing.
   */
  requiredChecks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        integrationId: Schema.NullOr(Schema.Number),
        state: Schema.Literals(['success', 'pending', 'failure', 'missing']),
        detail: Schema.optionalKey(Schema.String)
      })
    )
  ),
  /** The gate run ended with every required job green. */
  gatePassed: Schema.optionalKey(Schema.Boolean),
  /** The run of the gate-status workflow that set the head's required checks. */
  checksRun: Schema.optionalKey(Schema.Int),
  checksPassed: Schema.optionalKey(Schema.Boolean),
  /** The review status is set on the head (success), and its context. */
  reviewSet: Schema.optionalKey(Schema.Boolean),
  reviewContext: Schema.optionalKey(Schema.String),
  /** The squash commit on the base branch. */
  merged: Schema.optionalKey(Sha),
  /** A cancelled gate's cleanup (its run cancelled, its gate branch deleted) is done. */
  cleaned: Schema.optionalKey(Schema.Boolean)
})

export type GateFacts = typeof GateFacts.Type

/** Why a gate stopped without failing: the request no longer stands, or cannot be gated. */
export const RefusalReason = Schema.Literals([
  'BAD_REQUEST',
  'NOT_OPEN',
  'WRONG_BASE',
  'HEAD_MOVED',
  'TIP_MOVED',
  'MERGE_CONFLICT',
  'CI_DEFINITION_CHANGED',
  'NOT_GATE_ONLY',
  'CONFIG_INVALID',
  'REQUIRED_CHECK_FAILED'
])

export type RefusalReason = typeof RefusalReason.Type

/**
 * Whether what landed is what was gated: the squash commit's tree is the gated merge's and its
 * first parent the gated base; or its tree is another; or it landed on another base (`landed`: its
 * first parent, none for a root commit), the same tree on other history, which main's push's
 * `gate-verified` does not count either; or `merge-queue` could not tell (and why).
 */
export const Verification = Schema.TaggedUnion({
  Verified: {},
  TreeMismatch: { landed: Sha, gated: Sha },
  BaseMismatch: { landed: Schema.NullOr(Sha), gated: Sha },
  Unverified: { reason: Schema.String }
})

export type Verification = typeof Verification.Type

/** How a gate ended. Once the pull request merged, it is `Merged`, whatever happened after. */
export const GateOutcome = Schema.TaggedUnion({
  /** Merged: the squash commit, the gate run behind it, and whether it is what was gated. */
  Merged: { sha: Sha, gateRun: Schema.Int, verification: Verification },
  /**
   * A dry run that would have gone on to the gate run: the exact merge it built (on `base`, its
   * tree), the review description it would set, the squash title and the body's summary it would
   * write (the trailer names a gate run it never dispatched). Nothing pushed or dispatched.
   */
  DryPassed: {
    base: Sha,
    merge: Sha,
    tree: Sha,
    review: Schema.String,
    title: Schema.String,
    summary: Schema.String
  },
  /** Not gated: the request does not stand (a moved head, a conflict…). */
  Refused: { reason: RefusalReason, detail: Schema.String },
  /** Gated and failed, at `stage`. */
  Failed: { stage: GateStage, detail: Schema.String }
})

export type GateOutcome = typeof GateOutcome.Type

export const merged = GateOutcome.cases.Merged

export const dryPassed = GateOutcome.cases.DryPassed

export const refused = GateOutcome.cases.Refused

export const failed = GateOutcome.cases.Failed
