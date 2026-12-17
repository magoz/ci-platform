import { Clock, Duration, Effect, Option, Predicate } from 'effect'
import { GitHub } from '../github/api.ts'
import type { RunFilter } from '../github/api.ts'
import { GitHubRequestFailed } from '../github/errors.ts'
import type { GitHubError } from '../github/errors.ts'
import type { Job, RepoName, WorkflowRun } from '../github/types.ts'
import { GateEnv } from './env.ts'
import { Journal } from './journal.ts'
import type { GateStage } from './model.ts'
import { describe, fail } from './stop.ts'

/** A finished run and its latest attempt's jobs. */
export type FinishedRun = { readonly run: WorkflowRun; readonly jobs: ReadonlyArray<Job> }

/**
 * Whether a GitHub failure passes by itself: the rate limit or `merge-queue`'s budget (until their
 * time), no answer, or GitHub's own error (5xx). Anything else (a 404, a 422) is an answer to act
 * on.
 */
export const isTransient = (error: GitHubError) =>
  Predicate.isTagged(error, 'GitHubRateLimited') ||
  Predicate.isTagged(error, 'GitHubBudgetExhausted') ||
  Predicate.isTagged(error, 'GitHubUnreachable') ||
  (error instanceof GitHubRequestFailed && error.status >= 500)

/** Whether GitHub answered 404: no such thing, or (right after a write) not yet. */
export const isNotFound = (error: GitHubError) =>
  error instanceof GitHubRequestFailed && error.status === 404

/**
 * Whether a failed request never took effect: GitHub's rate limit refused it, or `merge-queue`'s
 * budget kept it from being sent. A write that failed so can be sent again; one with no answer
 * (unreachable, a 5xx) may have happened, and is looked at before anything else.
 */
export const isUnsent = (error: GitHubError) =>
  Predicate.isTagged(error, 'GitHubRateLimited') ||
  Predicate.isTagged(error, 'GitHubBudgetExhausted')

/**
 * `call`, tried again after each `retryable` failure (by default the transient ones) until
 * `deadline` (epoch ms): after the rate limit or the budget, at the time they say; after anything
 * else, a poll later. Any other failure, or one past the deadline, stands.
 */
export const untilDeadline = <A, R>(
  call: Effect.Effect<A, GitHubError, R>,
  deadline: number,
  retryable: (error: GitHubError) => boolean = isTransient
): Effect.Effect<A, GitHubError, R | GateEnv | Journal> =>
  call.pipe(
    Effect.catchIf(retryable, error =>
      Effect.gen(function* () {
        const { timings } = yield* GateEnv
        const journal = yield* Journal
        const now = yield* Clock.currentTimeMillis

        if (now >= deadline) return yield* Effect.fail(error)

        const until =
          Predicate.isTagged(error, 'GitHubRateLimited') ||
          Predicate.isTagged(error, 'GitHubBudgetExhausted')
            ? error.until
            : now + Duration.toMillis(timings.poll)

        yield* journal.log(`${describe(error)}: trying again`)
        yield* Effect.sleep(Duration.millis(Math.max(0, Math.min(until, deadline) - now)))

        return yield* untilDeadline(call, deadline, retryable)
      })
    )
  )

/**
 * The run a dispatch started: the newest run `filter` lists that `matches` (created no earlier
 * than five seconds before `since`, when given), looked for every few seconds for `window` (the
 * timings' `findRun` by default; a zero window looks once); none when it never appears.
 */
export const lookupRun = (
  repo: RepoName,
  filter: RunFilter,
  matches: (run: WorkflowRun) => boolean,
  since: Option.Option<number>,
  window?: Duration.Duration
) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const { timings } = yield* GateEnv
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(window ?? timings.findRun)

    for (;;) {
      const runs = yield* untilDeadline(github.listRuns(repo, filter), deadline)

      const found = runs.find(
        run =>
          matches(run) &&
          Option.match(since, {
            onNone: () => true,
            onSome: at => Date.parse(run.created_at) >= at - 5000
          })
      )

      if (found !== undefined) return Option.some(found.id)

      if ((yield* Clock.currentTimeMillis) >= deadline) return Option.none<number>()

      yield* Effect.sleep(Duration.seconds(3))
    }
  })

/** `lookupRun`, failing the gate at `stage` when the run never appears. */
export const findRun = (
  stage: GateStage,
  repo: RepoName,
  named: Option.Option<number>,
  filter: RunFilter,
  matches: (run: WorkflowRun) => boolean,
  since: Option.Option<number>
) =>
  Effect.gen(function* () {
    const { timings } = yield* GateEnv

    if (Option.isSome(named)) return named.value

    const found = yield* lookupRun(repo, filter, matches, since)

    if (Option.isSome(found)) return found.value

    return yield* fail(
      stage,
      [
        `no ${filter.workflow} run on ${filter.branch ?? 'any branch'} appeared within`,
        Duration.format(timings.findRun)
      ].join(' ')
    )
  })

/**
 * Force-cancels run `id` and reads it back once it had `cancelSettle` to take; a run still not
 * completed is force-cancelled once more and read again. Force, not a plain cancel: a plain one
 * leaves the jobs that run `if: always()` (web's `test` and `e2e` verdicts) queued, and they took
 * two box runners nine minutes later (#848's run 48149323324). A run that ended already (GitHub's
 * 409) is just read back; one GitHub does not serve yet (a 404, right after its dispatch) is tried
 * again a poll later while within `notFoundGrace` of `dispatchedAt` (when given). What happened,
 * for the log: `force-cancelled`, `force-cancelled (second try)`, or `still <status> after two
 * force-cancels` (reported, not hidden: a run left so may still take a runner).
 */
export const cancelConfirmed = (repo: RepoName, id: number, dispatchedAt?: number) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const { timings } = yield* GateEnv

    const once = github.forceCancelRun(repo, id).pipe(
      Effect.catchIf(
        error => error instanceof GitHubRequestFailed && error.status === 409,
        () => Effect.void
      ),
      Effect.andThen(Effect.sleep(timings.cancelSettle)),
      Effect.andThen(github.run(repo, id)),
      Effect.map(run => run.status)
    )

    const attempt: Effect.Effect<string | null, GitHubError, GitHub | GateEnv> = once.pipe(
      Effect.catchIf(isNotFound, error =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          if (
            dispatchedAt === undefined ||
            now - dispatchedAt >= Duration.toMillis(timings.notFoundGrace)
          ) {
            return yield* Effect.fail(error)
          }

          yield* Effect.sleep(timings.poll)

          return yield* attempt
        })
      )
    )

    if ((yield* attempt) === 'completed') return 'force-cancelled'

    const after = yield* attempt

    return after === 'completed'
      ? 'force-cancelled (second try)'
      : `still ${after ?? 'unknown'} after two force-cancels`
  })

/**
 * The box's labels: the listener's heavy scale sets (`sets`: `<repo>-gate`, `<repo>-normal`), each
 * of which a job names alone (box `ci-runner.md`, § The listener), and the retired minter's runner
 * labels, a full run's and the light lane's (`full`, `light`: nothing serves them now).
 */
export type RunnerLabels = {
  readonly full: string
  readonly light: string
  readonly sets?: ReadonlyArray<string>
  /** Every scale set of the repository's, one a class (`-gate`, `-normal`, `-tail`, `-light`). */
  readonly listenerSets?: ReadonlyArray<string>
}

/**
 * A repository's labels for its gate: its heavy scale sets, and its config's retired minter labels.
 * The listener names its sets after the repository and its `CI_LISTENER_SET_TAG` (`acme/web`:
 * `web-gate`, `web-normal`; tagged `proof`, `web-proof-gate`); a job's `runs-on` names one of them
 * while the repository sends its runs there (`BOX_POOL=listener`).
 */
export const labelsFor = (labels: RunnerLabels, repo: string, tag = ''): RunnerLabels => {
  const name = [repo.slice(repo.indexOf('/') + 1), ...(tag === '' ? [] : [tag])].join('-')

  return {
    ...labels,
    sets: [`${name}-gate`, `${name}-normal`],
    listenerSets: ['gate', 'normal', 'tail', 'light'].map(each => `${name}-${each}`)
  }
}

/** The gate environment's listener set tag, none without one. */
export const setTagOf = (env: { readonly listenerSetTag?: Effect.Effect<string> | undefined }) =>
  env.listenerSetTag ?? Effect.succeed('')

/** A job's statuses before a runner took it (GitHub gives a queued job a `started_at` already). */
const notStarted = new Set(['queued', 'waiting', 'pending', 'requested'])

/**
 * When the machine admitted the run: the first start of a heavy job (a listener's heavy set,
 * `web-gate`, `web-normal`; or the retired minter's demand label, not its light lane's) that a
 * runner took. A light job starts at once, and so does a listener's tail job once its needs are
 * met; a skipped one never runs; a queued one carries its queueing time as `started_at` (web's #789
 * read "admitted after 1s" while every full job still queued).
 */
export const admittedAt = (jobs: ReadonlyArray<Job>, labels: RunnerLabels) =>
  Option.fromNullishOr(
    jobs
      .filter(
        job =>
          job.conclusion !== 'skipped' &&
          !notStarted.has(job.status) &&
          (job.labels.includes(labels.full) ||
            (labels.sets ?? []).some(set => job.labels.includes(set))) &&
          !job.labels.includes(labels.light)
      )
      .flatMap(job => (job.started_at === null ? [] : [Date.parse(job.started_at)]))
      .toSorted((left, right) => left - right)[0]
  )

/**
 * Where a run's machine jobs ask to run, from their own labels (fixed when GitHub queued them): a
 * job naming any of the listener's sets (`<repo>-gate`, `-normal`, `-tail`, `-light`) is the
 * listener's; one naming the retired minter's labels (a full run's or the light lane's) is
 * `minter`, which nothing serves (its gate stalls, said as such); none while no machine job is
 * listed. The repository's `BOX_POOL` at the run's creation decided it.
 */
export const poolOf = (
  jobs: ReadonlyArray<Job>,
  labels: RunnerLabels
): Option.Option<'listener' | 'minter'> =>
  jobs.some(job =>
    [...(labels.listenerSets ?? []), ...(labels.sets ?? [])].some(set => job.labels.includes(set))
  )
    ? Option.some('listener')
    : jobs.some(job => job.labels.includes(labels.full) || job.labels.includes(labels.light))
      ? Option.some('minter')
      : Option.none()

export type WaitLimits = {
  readonly stage: GateStage
  /** When the run was dispatched (epoch ms). */
  readonly since: number
  /** From `since` to the admission; none to count everything from `since` against `runCap`. */
  readonly queueCap: Option.Option<Duration.Duration>
  readonly runCap: Duration.Duration
  readonly labels: RunnerLabels
  /**
   * Whether a run past its deadline is cancelled: the gate's own run is; main's push run (the
   * deploy) and the gate-status run never are, the gate only stops waiting for them.
   */
  readonly cancelOnTimeout: boolean
  /** Told the admission once it is seen (the gate records it). */
  readonly onAdmitted: (at: number) => Effect.Effect<void>
  /** Told the run's pool (`poolOf`) once its jobs say it (the gate records it); none: not told. */
  readonly onPool?: ((pool: 'listener' | 'minter') => Effect.Effect<void>) | undefined
}

const overdueMessage = (
  now: number,
  admitted: Option.Option<number>,
  limits: WaitLimits,
  run: WorkflowRun,
  jobs: ReadonlyArray<Job>,
  stuckCap: Duration.Duration
) =>
  Option.match(admitted, {
    onNone: () => {
      const waited = now - limits.since

      const stuck =
        jobs.length === 0 &&
        (run.status === 'pending' || run.status === 'queued' || run.status === 'waiting')

      if (stuck && waited > Duration.toMillis(stuckCap)) {
        return Option.some(
          [
            `pending with no job ${Duration.format(stuckCap)} after its dispatch: a stuck`,
            'concurrency group (only a new run helps)'
          ].join(' ')
        )
      }

      const cap = Option.getOrElse(limits.queueCap, () => limits.runCap)

      if (waited <= Duration.toMillis(cap)) return Option.none()

      return Option.some(
        Option.isSome(limits.queueCap)
          ? `not admitted ${Duration.format(cap)} after its dispatch (the machine's queue)`
          : `not done ${Duration.format(cap)} after its dispatch`
      )
    },
    onSome: at =>
      now - at > Duration.toMillis(limits.runCap)
        ? Option.some(`not done ${Duration.format(limits.runCap)} after its admission`)
        : Option.none()
  })

/**
 * Waits for run `id` to end, looking every `poll`. The deadline is admission-aware: the queue (to
 * the first full job's start) has its own cap, and the run's own time is counted from its
 * admission; a run pending with no job past `stuckCap` is stuck, not queued. A GitHub failure
 * that passes by itself (the rate limit, no answer, a 5xx) is waited out within the deadline. Until
 * the run and its jobs were read once, a 404 within `notFoundGrace` of the dispatch (`since`) is
 * GitHub not caught up yet, read again on the next poll; after either, a 404 is an answer. A run
 * past a deadline is cancelled when `cancelOnTimeout`, and the gate fails saying which.
 */
export const waitForRun = (repo: RepoName, id: number, limits: WaitLimits) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const journal = yield* Journal
    const { timings, denial } = yield* GateEnv
    let admitted = Option.none<number>()
    let pool = Option.none<'listener' | 'minter'>()
    let seen = false
    let saidNotYet = false

    // The latest the wait can run: the queue's cap and the run's, both spent.
    const deadline =
      limits.since +
      Duration.toMillis(Option.getOrElse(limits.queueCap, () => Duration.zero)) +
      Duration.toMillis(limits.runCap)

    for (;;) {
      const read = yield* Effect.all([
        untilDeadline(github.run(repo, id), deadline),
        untilDeadline(github.runJobs(repo, id), deadline)
      ]).pipe(
        Effect.asSome,
        Effect.catchIf(
          error => !seen && isNotFound(error),
          error =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis

              if (now - limits.since >= Duration.toMillis(timings.notFoundGrace)) {
                return yield* Effect.fail(error)
              }

              if (!saidNotYet) {
                saidNotYet = true
                yield* journal.log(`run ${id}: ${describe(error)}: not readable yet, reading again`)
              }

              return Option.none()
            })
        )
      )

      if (Option.isNone(read)) {
        yield* Effect.sleep(timings.poll)
        continue
      }

      const [run, jobs] = read.value

      if (!seen && saidNotYet) yield* journal.log(`run ${id}: GitHub run and jobs now readable`)
      seen = true

      if (run.status === 'completed') return { run, jobs } satisfies FinishedRun

      const now = yield* Clock.currentTimeMillis

      if (Option.isNone(pool)) {
        pool = poolOf(jobs, limits.labels)

        if (Option.isSome(pool) && limits.onPool !== undefined) yield* limits.onPool(pool.value)
      }

      if (Option.isNone(admitted)) {
        admitted = admittedAt(jobs, limits.labels)

        if (Option.isSome(admitted)) {
          const queued = Duration.millis(Math.max(0, admitted.value - limits.since))

          yield* limits.onAdmitted(admitted.value)
          yield* journal.log(`run ${id} admitted after ${Duration.format(queued)}`)
        }
      }

      const rejected = limits.stage === 'gate' ? denial?.(repo, id, now) : undefined

      const overdue =
        rejected === undefined
          ? overdueMessage(now, admitted, limits, run, jobs, timings.stuckCap)
          : Option.some(rejected)

      if (Option.isSome(overdue)) {
        if (limits.cancelOnTimeout) {
          yield* cancelConfirmed(repo, id, limits.since).pipe(
            Effect.flatMap(how => journal.log(`run ${id} ${overdue.value}: ${how}`)),
            Effect.catch(error =>
              journal.log(`run ${id} ${overdue.value}: not cancelled (${describe(error)})`)
            )
          )
        } else {
          yield* journal.log(`run ${id} ${overdue.value}: no longer waited for (not cancelled)`)
        }

        return yield* fail(limits.stage, `run ${id} ${overdue.value}`)
      }

      yield* Effect.sleep(timings.poll)
    }
  })

/** The required jobs of a finished run that did not succeed (missing ones included). */
export const failedJobs = (jobs: ReadonlyArray<Job>, required: ReadonlyArray<string>) =>
  required.filter(name => !jobs.some(job => job.name === name && job.conclusion === 'success'))
