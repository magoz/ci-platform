import { Cause, Clock, Duration, Effect, Exit, Option } from 'effect'
import { Git } from '../git/git.ts'
import { GitHub } from '../github/api.ts'
import type { QuarantineSource } from './quarantine.ts'
import { GateEnv, gateBranch } from './env.ts'
import { Journal } from './journal.ts'
import { dryPassed, failed, GateOutcome } from './model.ts'
import { prepare } from './prepare.ts'
import type { Prepared } from './prepare.ts'
import { mergeTitle, reviewDescription, squashSummary } from './request.ts'
import type { GateRequest } from './request.ts'
import { cancelConfirmed, isNotFound, lookupRun } from './runs.ts'
import { gateRun, gateRunFilter, headChecks, land, landed, requiredChecks } from './steps.ts'
import { describe, failedAt } from './stop.ts'

/**
 * The gate run of a gate that ended knowing only its dispatch intent: looked up by the facts alone
 * (the workflow and the merge: a resumed gate refused before its config was read still has them),
 * for what is left of the `findRun` window since the dispatch (a run that has not appeared by then
 * is not waited for again; the lookup that ended the gate already did). None after a refused
 * dispatch, or when the lookup fails.
 */
const unrecordedRun = (request: GateRequest) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts
    const { dispatchedAt, gateWorkflow, merge } = facts

    if (dispatchedAt === undefined || gateWorkflow === undefined || merge === undefined) {
      return Option.none<number>()
    }

    if (facts.dispatchRefused === true) return Option.none<number>()

    const now = yield* Clock.currentTimeMillis
    const left = Math.max(0, dispatchedAt + Duration.toMillis(env.timings.findRun) - now)
    const { filter, matches } = gateRunFilter(gateWorkflow, request.pr, merge)

    return yield* lookupRun(request.repo, filter, matches, Option.none(), Duration.millis(left))
  }).pipe(Effect.catch(() => Effect.succeedNone))

/**
 * After a gate ends (not when it is interrupted: a restart resumes it), or once it is cancelled
 * (the queue interrupts it, then calls this): its gate run cancelled if still going (looked up by
 * its branch and merge when only its dispatch was recorded), and its gate branch deleted. Best
 * effort: what fails is logged.
 */
export const cleanupGate = (request: GateRequest) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const git = yield* Git
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts

    const run =
      facts.gateRun === undefined ? yield* unrecordedRun(request) : Option.some(facts.gateRun)

    if (Option.isSome(run)) {
      const id = run.value

      // A run GitHub does not serve yet (right after its dispatch, #848) is cancelled all the same.
      yield* github.run(request.repo, id).pipe(
        Effect.map(found => found.status === 'completed'),
        Effect.catchIf(isNotFound, () => Effect.succeed(false)),
        Effect.flatMap(completed =>
          completed
            ? Effect.void
            : cancelConfirmed(request.repo, id, facts.dispatchedAt).pipe(
                Effect.flatMap(how => journal.log(`gate run ${id} ${how}`))
              )
        ),
        Effect.catch(error => journal.log(`could not cancel gate run ${id}: ${describe(error)}`))
      )
    }

    // The gate branch, only while it still holds this gate's merge (a lease): a push this gate
    // made but did not record yet is deleted too, and a branch tm.sh (re)pushed never is. A dry
    // gate pushes nothing.
    if (facts.merge !== undefined && !request.dry) {
      const branch = gateBranch(request.pr)

      yield* git
        .deleteRemoteRef(
          env.mirror(request.repo),
          env.remote(request.repo),
          `refs/heads/${branch}`,
          facts.merge
        )
        .pipe(
          Effect.flatMap(deleted => (deleted ? journal.log(`${branch} deleted`) : Effect.void)),
          Effect.catch(error => journal.log(`could not delete ${branch}: ${describe(error)}`))
        )
    }
  })

// A gate run that ended without success still gives the head its checks: failures, saying so (a
// later green gate replaces them). Only for a run seen to end: one that never ran says nothing
// about the head. Best effort.
const reportFailedRun = (request: GateRequest, prepared: Prepared) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const facts = yield* journal.facts

    if (facts.gateRun === undefined || facts.gateConclusion === undefined) return

    if (facts.gatePassed === true) return

    yield* headChecks(request, prepared, facts.gateRun, true).pipe(
      Effect.catchTag('GateStop', () =>
        journal.log("could not report the failed gate run on the head's checks")
      )
    )
  })

/**
 * A review status this gate set (success) on a head it then did not merge: set again as
 * `failure`, saying why, so the head does not keep a green review the gate withdrew (a person
 * merging it by hand would be let through). Best effort.
 */
const retractReview = (request: GateRequest, outcome: GateOutcome) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const journal = yield* Journal
    const facts = yield* journal.facts

    if (facts.reviewSet !== true || facts.reviewContext === undefined) return

    const why = GateOutcome.match(outcome, {
      Merged: () => Option.none<string>(),
      DryPassed: () => Option.none<string>(),
      Refused: ({ reason, detail }) => Option.some(`merge-queue refused: ${reason}: ${detail}`),
      Failed: ({ stage, detail }) => Option.some(`merge-queue failed at ${stage}: ${detail}`)
    }).pipe(
      Option.flatMap(text => reviewDescription(text.replaceAll(/\s+/gu, ' '))),
      Option.map(description => description.text)
    )

    if (Option.isNone(why)) return

    yield* github
      .createStatus(request.repo, request.head, {
        state: 'failure',
        context: facts.reviewContext,
        description: why.value
      })
      .pipe(
        Effect.andThen(journal.log(`${facts.reviewContext} set to failure: ${why.value}`)),
        Effect.catch(error =>
          journal.log(`could not set ${facts.reviewContext} to failure: ${describe(error)}`)
        )
      )
  })

/**
 * A dry gate's end, right after preparing: what it would push and dispatch, and what it would
 * write, said and returned (`DryPassed`, for the parity with tm.sh); nothing pushed, dispatched or
 * set, so it adds no load to the box and never touches a gate branch tm.sh may hold.
 */
const dryGate = (request: GateRequest, prepared: Prepared) =>
  Effect.gen(function* () {
    const git = yield* Git
    const journal = yield* Journal
    const env = yield* GateEnv
    const { config, pull, merge, base } = prepared
    const tree = yield* git.treeOf(env.mirror(request.repo), merge)
    const title = mergeTitle(pull.title, request.pr)

    yield* journal.log(
      [
        `DRY: would push ${merge} (tree ${tree}) to ${gateBranch(request.pr)} and dispatch`,
        `${config.verify.workflow} with ${JSON.stringify(config.verify.inputs)}; nothing pushed`
      ].join(' ')
    )
    yield* journal.log(
      [
        `DRY: would set ${config.reviewStatus ?? 'no status'} (${prepared.review}), squash`,
        `as: ${title}`
      ].join(' ')
    )
    yield* journal.stage('done')

    return dryPassed.make({
      base,
      merge,
      tree,
      review: prepared.review,
      title,
      summary: squashSummary(pull.body)
    })
  }).pipe(failedAt('preparing'))

/**
 * One gate, from request to merge: prepare (the request, the PR, the exact merge), the gate run
 * (dispatched once and waited for), the head's checks from it, and the landing (tip and head
 * unmoved, review status, squash merge), then the check that what landed is what was gated. Never
 * fails: every way it can end is a `GateOutcome`, and once the PR merged it is `Merged`. The
 * deploy is not the gate's: the queue starts its watch (`watchDeploy`) as a task of its own.
 * Interrupted, it leaves everything as it is, for a resume.
 */
export const runGate = (
  request: GateRequest
): Effect.Effect<GateOutcome, never, GitHub | Git | Journal | GateEnv | QuarantineSource> =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const prepared = yield* prepare(request)

    if (request.dry) return yield* dryGate(request, prepared)

    const run = yield* gateRun(request, prepared).pipe(
      Effect.tapError(() => (request.dry ? Effect.void : reportFailedRun(request, prepared)))
    )

    yield* headChecks(request, prepared, run, false)
    yield* requiredChecks(request)

    const outcome = yield* landed(request, prepared, yield* land(request, prepared, run), run)

    yield* journal.stage('done')

    return outcome
  }).pipe(
    Effect.catchTag('GateStop', stop =>
      retractReview(request, stop.outcome).pipe(
        Effect.andThen(Journal.use(journal => journal.stage('done'))),
        Effect.as(stop.outcome)
      )
    ),
    Effect.onExit(exit => {
      if (Exit.hasInterrupts(exit)) return Effect.void

      // A gate that died (a bug, a state it could not write) withdraws its review too, saying the
      // stage it died at.
      const died = Exit.isFailure(exit)
        ? Journal.use(journal => journal.currentStage).pipe(
            Effect.flatMap(stage =>
              retractReview(
                request,
                failed.make({
                  stage,
                  detail: `merge-queue failed: ${Cause.pretty(exit.cause).split('\n')[0] ?? ''}`
                })
              )
            )
          )
        : Effect.void

      return died.pipe(Effect.andThen(cleanupGate(request)))
    }),
    Effect.tap(outcome =>
      Journal.use(journal => journal.log(`outcome: ${JSON.stringify(outcome)}`))
    )
  )
