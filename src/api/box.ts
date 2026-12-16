import { Schema } from 'effect'

/**
 * The box's self-hosted CI as `GET /api/status` carries it (`box`): Panel's `CiSummary` (its
 * `src/domain/Ci.ts`, the merge queue apart: `merge-queue`'s queues are the status's own), moved
 * here from Panel with its computation (`src/box/`). Optional fields are left out when unknown,
 * never null.
 */

/** A job as its chip shows it. */
export const CiJobState = Schema.Literals([
  'queued',
  'running',
  'success',
  'failure',
  'cancelled',
  'skipped'
])

export type CiJobState = typeof CiJobState.Type

/** One job of a run on the box (its `runs-on` names the minter's full or light label). */
export const CiJob = Schema.Struct({ name: Schema.String, state: CiJobState })

export type CiJob = typeof CiJob.Type

/**
 * What started a run: a pull request's push, a push (to `main`), the merge gate's dispatch on
 * `gate/pr-<N>`, another dispatch, or anything else (a schedule).
 */
export const CiEvent = Schema.Literals(['pull_request', 'push', 'gate', 'dispatch', 'other'])

export type CiEvent = typeof CiEvent.Type

/** The minter's two queues: full runs and light ones. */
export const CiClass = Schema.Literals(['full', 'light'])

export type CiClass = typeof CiClass.Type

/**
 * A job of a run's workflow, as its file names it (read at the run's commit): what a waiting run
 * will run, before GitHub lists any job of it. `name` is the job's own (`unit (…)`: an expression
 * left as `…`, GitHub's names fill it in), else its id; `needs`, the jobs it waits for. A job that
 * calls another workflow (`uses:`) is one stage here: the called workflow's jobs are not listed
 * (GitHub names them `<caller> / <job>` when they run).
 */
export const WorkflowStage = Schema.Struct({
  job: Schema.String,
  name: Schema.String,
  needs: Schema.optionalKey(Schema.Array(Schema.String))
})

export type WorkflowStage = typeof WorkflowStage.Type

/** A run of one of the minter's repositories, admitted or waiting. */
export const CiRun = Schema.Struct({
  denial: Schema.optionalKey(Schema.String),
  /** `owner/name`. */
  repo: Schema.String,
  id: Schema.Number,
  /** The run on GitHub. */
  url: Schema.String,
  event: CiEvent,
  /** The branch it runs on (`gate/pr-820`, `main`, a pull request's head). */
  branch: Schema.String,
  /** Its pull request: a pull request's run, or the merge gate's (`gate/pr-<N>`). */
  pr: Schema.optionalKey(Schema.Number),
  /** GitHub's title for it: the pull request's or the head commit's (the gate's: its PR's). */
  title: Schema.String,
  class: CiClass,
  /** When it started on GitHub, epoch ms: its place in the admission's queue. */
  startedAt: Schema.Number,
  /** When its first job on the box started, epoch ms; absent while none has. */
  runningSince: Schema.optionalKey(Schema.Number),
  /** Its jobs on the box, in GitHub's order (none while it waits). */
  jobs: Schema.Array(CiJob),
  /** GitHub's word on the run (`queued`, `in_progress`, `completed`…); absent until read. */
  status: Schema.optionalKey(Schema.String),
  /** How it ended once `completed` (`success`, `failure`, `cancelled`…); absent before. */
  conclusion: Schema.optionalKey(Schema.String),
  /** Its workflow's name (`verify`, `fast`); absent when GitHub's run did not say. */
  workflow: Schema.optionalKey(Schema.String),
  /**
   * Every job of its workflow, in the file's order; absent until read (or unreadable). A stage
   * with no matching job once the run completed did not run (an `if:` kept it out: web's
   * `deploy-production` on a pull request's run).
   */
  stages: Schema.optionalKey(Schema.Array(WorkflowStage))
})

export type CiRun = typeof CiRun.Type

/** The latest box run that failed: its failing job and, when GitHub annotated it, why. */
export const CiFailure = Schema.Struct({
  repo: Schema.String,
  id: Schema.Number,
  url: Schema.String,
  event: CiEvent,
  branch: Schema.String,
  pr: Schema.optionalKey(Schema.Number),
  title: Schema.String,
  /** When it ended, epoch ms. */
  at: Schema.Number,
  /** The first failed job on the box, once read (`e2e (chromium)`). */
  job: Schema.optionalKey(Schema.String),
  /** That job's failed step (`Run tests`). */
  step: Schema.optionalKey(Schema.String),
  /** Where its first failure annotation points (`src/x.test.ts:42`, a test's title). */
  test: Schema.optionalKey(Schema.String),
  /** The annotation's message, its first line. */
  message: Schema.optionalKey(Schema.String)
})

export type CiFailure = typeof CiFailure.Type

/**
 * Pressure stall information `some` (%): the share of time a task waited, over 10 s, 1 and 5 min.
 */
export const CiPressure = Schema.Struct({
  avg10: Schema.Number,
  avg60: Schema.Number,
  avg300: Schema.Number
})

export type CiPressure = typeof CiPressure.Type

/** Used out of a cap. */
export const CiCount = Schema.Struct({ used: Schema.Number, cap: Schema.Number })

export type CiCount = typeof CiCount.Type

/** Bytes used out of a total. */
export const CiSpace = Schema.Struct({ used: Schema.Number, total: Schema.Number })

/**
 * The listener's classes against their budgets (its queue.json, while it runs): heavy (gate and
 * normal together) and its gate reserve (normal runners at most heavy less it), light, tail.
 */
export const CiListenerBudgets = Schema.Struct({
  heavy: CiCount,
  reserve: Schema.Number,
  light: CiCount,
  tail: CiCount
})

export type CiListenerBudgets = typeof CiListenerBudgets.Type

/**
 * The machine as the minter sees it: slots running a job out of `CI_SLOTS`, the full and light
 * runs admitted out of their caps, the CPU and memory pressure and swap in use (each absent when
 * unreadable).
 */
export const CiBox = Schema.Struct({
  history: Schema.optionalKey(
    Schema.Struct({
      jobs: Schema.Number,
      meanWaitSeconds: Schema.Number,
      hostedMinutes: Schema.Number,
      apiCachePercent: Schema.optionalKey(Schema.Number)
    })
  ),
  slots: CiCount,
  /** The minter's full and light runs against its caps (zero caps once it has no slots). */
  full: CiCount,
  light: CiCount,
  /** The slots the minter answers (`config.env`); 0 from box step 4d's split. */
  minterSlots: Schema.optionalKey(Schema.Number),
  /** The listener's classes against their budgets, while it runs. */
  listener: Schema.optionalKey(CiListenerBudgets),
  cpu: Schema.optionalKey(CiPressure),
  memory: Schema.optionalKey(CiPressure),
  swap: Schema.optionalKey(CiSpace)
})

export type CiBox = typeof CiBox.Type

/** A run the minter holds, by repository and id. */
export const CiRunKey = Schema.Struct({ repo: Schema.String, id: Schema.Number })

export type CiRunKey = typeof CiRunKey.Type

/** The box's CI now; absent from the status where no minter runs. */
export const BoxSummary = Schema.Struct({
  /** When it was read, epoch ms. */
  at: Schema.Number,
  /** The minter's last look at GitHub, epoch ms (its answers are what this shows). */
  polledAt: Schema.optionalKey(Schema.Number),
  /** The admitted runs, oldest first. */
  running: Schema.Array(CiRun),
  /** The runs waiting for admission, oldest first. */
  waiting: Schema.Array(CiRun),
  /** The latest finished box run failed (a cancelled one counts as neither). */
  failed: Schema.Boolean,
  latestFailure: Schema.optionalKey(CiFailure),
  box: CiBox,
  /**
   * Admitted runs of a repository the minter no longer mints for (renamed, dropped from
   * `CI_REPOS`): each holds a slot no runner will use. `merge-queue` reports them; the minter drops
   * them.
   */
  stranded: Schema.Array(CiRunKey)
})

export type BoxSummary = typeof BoxSummary.Type
