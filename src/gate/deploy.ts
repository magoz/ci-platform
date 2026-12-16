import { Clock, Effect, Option, Result, Schema } from 'effect'
import type { GitHub } from '../github/api.ts'
import type { RepoName, Sha } from '../github/types.ts'
import type { RepoConfig } from './config.ts'
import { GateEnv } from './env.ts'
import { Journal } from './journal.ts'
import { GateOutcome } from './model.ts'
import { findRun, labelsFor, setTagOf, waitForRun } from './runs.ts'
import { describe } from './stop.ts'
import type { GateStop } from './stop.ts'

/**
 * How main's push run of a merge deployed: its run (none when it never appeared), the deploy job's
 * conclusion, the smoke step's, and what to say about it. `conclusion` is GitHub's, or `none` (the
 * repository deploys nothing), `not-found`, `timed-out` or `unknown` when the watch could not tell.
 */
export const DeployOutcome = Schema.Struct({
  run: Schema.NullOr(Schema.Int),
  conclusion: Schema.String,
  smoke: Schema.String,
  detail: Schema.String
})

export type DeployOutcome = typeof DeployOutcome.Type

/** A deploy passed: its job succeeded (or there was none) and its smoke step too. */
export const deployPassed = (outcome: DeployOutcome) =>
  (outcome.conclusion === 'success' || outcome.conclusion === 'none') &&
  (outcome.smoke === 'success' || outcome.smoke === 'none')

const stopDetail = (stop: GateStop) =>
  GateOutcome.guards.Failed(stop.outcome) ? stop.outcome.detail : 'stopped'

/**
 * The deploy watch, apart from the gate (the queue frees the repository once the PR merged; the
 * watch is its own tracked task, phase 4): main's push run of `sha` found by its commit (whenever
 * it was created: it may predate the watch), and waited for, never cancelled, then its deploy job's
 * and smoke step's conclusions. A run already found (`known`) is waited for again; `onRun` records
 * one found. Never fails: what it cannot tell is in the outcome.
 */
export const watchDeploy = (
  repo: RepoName,
  sha: Sha,
  config: RepoConfig,
  known: Option.Option<number>,
  onRun: (run: number) => Effect.Effect<void>
): Effect.Effect<DeployOutcome, never, GitHub | GateEnv | Journal> =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const env = yield* GateEnv

    if (config.deploy === null) {
      return {
        run: null,
        conclusion: 'none',
        smoke: 'none',
        detail: 'the repository deploys nothing'
      }
    }

    const target = config.deploy

    yield* journal.stage('deploy')

    // Not found is a run that never appeared; a GitHub failure says nothing about the run.
    const found = yield* findRun(
      'deploy',
      repo,
      known,
      { workflow: config.verify.workflow, branch: config.base, event: 'push', headSha: sha },
      run => run.head_sha === sha,
      Option.none()
    ).pipe(
      Effect.map(id => Result.succeed(id)),
      Effect.catchTag('GateStop', () =>
        Effect.succeed(
          Result.fail<DeployOutcome>({
            run: null,
            conclusion: 'not-found',
            smoke: 'unknown',
            detail: `no push run of ${sha} appeared`
          })
        )
      ),
      Effect.catch(error =>
        Effect.succeed(
          Result.fail<DeployOutcome>({
            run: null,
            conclusion: 'unknown',
            smoke: 'unknown',
            detail: describe(error)
          })
        )
      )
    )

    if (Result.isFailure(found)) {
      yield* journal.log(`deploy of ${sha}: ${found.failure.detail}`)

      return found.failure
    }

    const id = found.success

    yield* onRun(id)

    const since = yield* Clock.currentTimeMillis

    return yield* waitForRun(repo, id, {
      stage: 'deploy',
      since,
      queueCap: Option.none(),
      runCap: env.timings.deployCap,
      labels: labelsFor(config.runnerLabels, repo, yield* setTagOf(env)),
      cancelOnTimeout: false,
      onAdmitted: () => Effect.void
    }).pipe(
      Effect.map(({ jobs }): DeployOutcome => {
        const job = jobs.find(each => each.name === target.job)
        const conclusion = job?.conclusion ?? 'missing'

        const smoke =
          target.smokeStep === null
            ? 'none'
            : (job?.steps?.find(step => step.name === target.smokeStep)?.conclusion ?? 'missing')

        return { run: id, conclusion, smoke, detail: `${target.job} ${conclusion}, smoke ${smoke}` }
      }),
      Effect.catchTag('GateStop', stop =>
        Effect.succeed<DeployOutcome>({
          run: id,
          conclusion: 'timed-out',
          smoke: 'unknown',
          detail: stopDetail(stop)
        })
      ),
      Effect.catch(error =>
        Effect.succeed<DeployOutcome>({
          run: id,
          conclusion: 'unknown',
          smoke: 'unknown',
          detail: describe(error)
        })
      ),
      Effect.tap(outcome => journal.log(`deploy run ${id}: ${outcome.detail}`))
    )
  })
