import { Clock, Duration, Effect, Option, Schedule } from 'effect'
import { Git } from '../git/git.ts'
import { GitHub } from '../github/api.ts'
import { GitHubRequestFailed } from '../github/errors.ts'
import type { GitHubError } from '../github/errors.ts'
import type { RepoName, Sha, WorkflowRun } from '../github/types.ts'
import { GateEnv, gateBranch } from './env.ts'
import { Journal } from './journal.ts'
import { merged, Verification } from './model.ts'
import type { Prepared } from './prepare.ts'
import {
  declaresQuarantine,
  describePlan,
  describeSkipped,
  planQuarantine,
  quarantineInputs
} from './quarantine.ts'
import type { QuarantinePlan } from './quarantine.ts'
import { checksOf, describeRequired, neverReportedHint, readRequired } from './required.ts'
import { mergeMessage, mergeTitle } from './request.ts'
import type { GateRequest } from './request.ts'
import {
  labelsFor,
  setTagOf,
  failedJobs,
  findRun,
  isTransient,
  isUnsent,
  lookupRun,
  untilDeadline,
  waitForRun
} from './runs.ts'
import { describe, fail, failedAt, refuse } from './stop.ts'
import type { GateStop } from './stop.ts'

/** How the gate finds its own verify run: `workflow` dispatched on its branch, on its merge. */
export const gateRunFilter = (workflow: string, pr: number, merge: Sha) => ({
  filter: {
    workflow,
    branch: gateBranch(pr),
    event: 'workflow_dispatch',
    headSha: merge
  },
  matches: (run: WorkflowRun) => run.head_sha === merge && run.head_branch === gateBranch(pr)
})

/** The quarantine plan takes at most this long; past it, no list (the run applies none). */
const quarantinePlanFor = Duration.minutes(2)

/**
 * The gate run's inputs: its workflow's own (`verify.inputs`), and, for a repository with a
 * quarantine whose workflow at the merge declares its inputs, the list it applies
 * (`src/gate/quarantine.ts`), recorded (its log names every test, its history the list) as
 * `quarantine`. Fails open: a plan that fails or takes too long is no list, said in the log.
 */
const gateInputs = (request: GateRequest, prepared: Prepared) =>
  Effect.gen(function* () {
    const git = yield* Git
    const journal = yield* Journal
    const env = yield* GateEnv
    const { config, merge } = prepared
    const base = config.verify.inputs

    if (config.quarantine === null) return base

    const file = `.github/workflows/${config.verify.workflow}`

    const text = yield* git
      .showFile(env.mirror(request.repo), merge, file)
      .pipe(Effect.orElseSucceed(() => Option.none<string>()))

    if (!Option.exists(text, declaresQuarantine)) {
      yield* journal.log(`quarantine: ${file} at the merge takes no quarantine inputs: none passed`)

      return base
    }

    const settings = {
      base: config.base,
      workflow: config.verify.workflow,
      artifact: config.quarantine.artifact,
      branchesVariable: config.quarantine.branchesVariable
    }

    const planned = yield* planQuarantine(request.repo, settings, skip =>
      journal.log(describeSkipped(skip))
    ).pipe(
      Effect.timeoutOrElse({
        duration: quarantinePlanFor,
        orElse: () =>
          Effect.succeed<QuarantinePlan>({
            applied: false,
            note: `the plan took over ${Duration.format(quarantinePlanFor)}`
          })
      })
    )

    const { inputs, plan } = quarantineInputs(planned, base)

    yield* journal.log(describePlan(plan))
    yield* journal.record({
      quarantine: plan.applied
        ? { applied: true, tests: plan.list.tests.length, run: plan.run, commit: plan.commit }
        : { applied: false, tests: 0, note: plan.note }
    })

    return inputs
  })

// A dispatch whose answer never came may still have started its run: it is looked for before the
// next try. Three tries at most.
const dispatchTries = 3

/**
 * The gate's verify run, dispatched once: the dispatch intent (`dispatchedAt`, `gateWorkflow`) is
 * recorded before the dispatch, and a gate that finds an intent with no run (it stopped in
 * between, or the dispatch's answer was lost) looks the run up by its branch and merge before it
 * dispatches again. A dispatch GitHub refused (a 422) is recorded as such: there is no run.
 *
 * Accepted: the lookup waits the timings' `findRun` (two minutes). A run GitHub creates later than
 * that after a lost answer is not seen, and the next try dispatches a second run on the same merge.
 * Both test the same tree: the gate waits for the one it found, and its cleanup cancels only that
 * one (the other runs to its end, in web's box layout in its own concurrency group).
 */
const dispatchGateRun = (request: GateRequest, prepared: Prepared) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const git = yield* Git
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts
    const { config, merge } = prepared
    const branch = gateBranch(request.pr)
    const { filter, matches } = gateRunFilter(config.verify.workflow, request.pr, merge)

    if (facts.dispatchedAt !== undefined) {
      const found = yield* lookupRun(request.repo, filter, matches, Option.none())

      if (Option.isSome(found)) {
        yield* journal.record({ gateRun: found.value })
        yield* journal.log(`gate run ${found.value}: found by its branch and merge (resumed)`)

        return { id: found.value, since: facts.dispatchedAt }
      }
    }

    yield* git.push(
      env.mirror(request.repo),
      env.remote(request.repo),
      merge,
      `refs/heads/${branch}`,
      true
    )

    // Fixed once: a try again, or a restart, dispatches with the same list.
    const inputs = facts.dispatchInputs ?? (yield* gateInputs(request, prepared))

    for (let attempt = 1; ; attempt += 1) {
      const dispatchedAt = yield* Clock.currentTimeMillis

      yield* journal.record({
        dispatchedAt,
        gateWorkflow: config.verify.workflow,
        gateBase: config.base,
        dispatchInputs: inputs
      })

      const named = yield* github
        .dispatch(request.repo, config.verify.workflow, branch, inputs)
        .pipe(
          Effect.tapError(error =>
            isTransient(error) ? Effect.void : journal.record({ dispatchRefused: true })
          ),
          Effect.asSome,
          Effect.catchIf(isTransient, error =>
            journal
              .log(`dispatch: ${describe(error)}; looking for its run`)
              .pipe(Effect.as(Option.none()))
          )
        )

      // `named` is none when the dispatch's answer was lost: its run may exist all the same.
      const found = yield* Option.match(Option.flatten(named), {
        onSome: id => Effect.succeedSome(id),
        onNone: () => lookupRun(request.repo, filter, matches, Option.some(dispatchedAt))
      })

      if (Option.isSome(found)) {
        yield* journal.record({ gateRun: found.value })
        yield* journal.log(
          [
            `gate run ${found.value} dispatched on ${branch}:`,
            `https://github.com/${request.repo}/actions/runs/${found.value}`
          ].join(' ')
        )

        return { id: found.value, since: dispatchedAt }
      }

      if (Option.isSome(named) || attempt >= dispatchTries) {
        return yield* fail(
          'gate',
          `no ${config.verify.workflow} run on ${branch} appeared after the dispatch`
        )
      }
    }
  })

/**
 * The gate run: the merge pushed to `gate/pr-<N>` and the repository's verify workflow dispatched
 * there, then waited for (admission-aware) until it ends with every required job green. A resumed
 * gate waits for the run it recorded (or finds by its intent), never dispatching a second.
 */
export const gateRun = (request: GateRequest, prepared: Prepared) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts
    const { config, merge } = prepared
    const branch = gateBranch(request.pr)

    yield* journal.stage('gate')

    const { id, since } =
      facts.gateRun !== undefined && facts.dispatchedAt !== undefined
        ? yield* journal
            .log(`gate run ${facts.gateRun}: waited for again (resumed)`)
            .pipe(Effect.as({ id: facts.gateRun, since: facts.dispatchedAt }))
        : yield* dispatchGateRun(request, prepared)

    const { run, jobs } = yield* waitForRun(request.repo, id, {
      stage: 'gate',
      since,
      queueCap: prepared.mode === 'shared' ? Option.none() : Option.some(env.timings.queueCap),
      runCap: env.timings.runCap,
      labels: labelsFor(config.runnerLabels, request.repo, yield* setTagOf(env)),
      cancelOnTimeout: true,
      onAdmitted: at => journal.record({ admittedAt: at }),
      onPool: pool => journal.record({ gatePool: pool })
    })

    yield* journal.record({ gateConclusion: run.conclusion ?? 'unknown' })

    // The run must be the gate's own: dispatched on its branch, on the merge (#819's lesson).
    if (run.event !== 'workflow_dispatch' || run.head_branch !== branch || run.head_sha !== merge) {
      return yield* fail(
        'gate',
        [
          `run ${run.id} is a ${run.event} run of ${run.head_sha} on`,
          `${run.head_branch ?? 'no branch'}, not the gate's`
        ].join(' ')
      )
    }

    const failing = failedJobs(jobs, config.requiredJobs)

    if (run.conclusion !== 'success' || failing.length > 0) {
      const named = failing.length === 0 ? '' : `: ${failing.join(', ')} did not succeed`

      return yield* fail('gate', `gate run ${run.id} ${run.conclusion ?? 'ended'}${named}`)
    }

    yield* journal.record({ gatePassed: true })
    yield* journal.log(`gate run ${run.id} passed: ${config.requiredJobs.join(', ')} green`)

    return run.id
  }).pipe(failedAt('gate'))

/** The display title `gate-status.yml` gives its run (`run-name:`), to find the one dispatched. */
export const gateStatusTitle = (pr: number, head: Sha) => `gate-status PR ${pr} ${head}`

/**
 * The base's tip must still be the one gated: else the merge would land on a tip never gated.
 * GitHub failures that pass are waited out until `deadline`.
 */
const tipUnmoved = (repo: RepoName, prepared: Prepared, deadline: number) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const tip = yield* untilDeadline(github.branchTip(repo, prepared.config.base), deadline)

    if (!Option.contains(tip, prepared.base)) {
      return yield* refuse(
        'TIP_MOVED',
        [
          `${prepared.config.base} is ${Option.getOrElse(tip, () => 'gone')}, not`,
          `${prepared.base}, the base gated: queue it again (the gate runs on the new tip)`
        ].join(' ')
      )
    }
  })

/**
 * The head's required checks from the gate run: the repository's gate-status workflow dispatched on
 * the base with the PR, the head and the run, and waited for (it sets GitHub Actions' commit
 * statuses `static`, `test` and `e2e`, since acme/web#846: the ruleset ignored check runs GitHub
 * put in a cancelled check suite; never cancelled). Only that run's conclusion is read, never the
 * head's checks themselves, so statuses or check runs alike. Success is required, and the base's
 * tip is checked first (checks for a merge that cannot land would mislead). With `failedRun` (the
 * gate run failed) its failure is the point, and nothing more is asked of it. A dry run dispatches
 * nothing: its statuses would change the head. A resumed gate keeps the checks it already has, or
 * waits for the run it dispatched.
 */
export const headChecks = (
  request: GateRequest,
  prepared: Prepared,
  run: number,
  failedRun: boolean
) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts
    const { config } = prepared
    const workflow = config.gateOnly.statusWorkflow

    // Shared repos keep their own PR checks. Never replace them, even on a failed dispatch.
    if (prepared.mode === 'shared') return
    const inputs = { pr: String(request.pr), head: request.head, run: String(run) }

    if (!failedRun && facts.checksPassed === true) return

    yield* journal.stage('checks')

    const since = yield* Clock.currentTimeMillis

    if (!failedRun) {
      yield* tipUnmoved(request.repo, prepared, since + Duration.toMillis(env.timings.checksCap))
    }

    const title = gateStatusTitle(request.pr, request.head)

    // The wait (and its grace for a run GitHub does not serve yet) counts from just before the
    // dispatch: the tip check above may have taken a while. `since` stays the lookup's floor.
    const dispatchedAt = yield* Clock.currentTimeMillis

    const id =
      !failedRun && facts.checksRun !== undefined
        ? facts.checksRun
        : yield* github
            .dispatch(request.repo, workflow, config.base, inputs)
            .pipe(
              Effect.flatMap(named =>
                findRun(
                  'checks',
                  request.repo,
                  named,
                  { workflow, branch: config.base, event: 'workflow_dispatch' },
                  found => found.display_title === title,
                  Option.some(since)
                )
              )
            )

    if (!failedRun) yield* journal.record({ checksRun: id })

    const { run: finished } = yield* waitForRun(request.repo, id, {
      stage: 'checks',
      since: dispatchedAt,
      queueCap: Option.none(),
      runCap: env.timings.checksCap,
      labels: labelsFor(config.runnerLabels, request.repo, yield* setTagOf(env)),
      cancelOnTimeout: false,
      onAdmitted: () => Effect.void
    })

    if (failedRun) {
      yield* journal.log(
        [
          `${workflow} run ${id} ${finished.conclusion ?? 'ended'}: the head's checks say the`,
          'gate failed'
        ].join(' ')
      )

      return
    }

    if (finished.conclusion !== 'success') {
      return yield* fail(
        'checks',
        `${workflow} run ${id} ${finished.conclusion ?? 'ended'}: the head's checks are not success`
      )
    }

    yield* journal.record({ checksPassed: true })
    yield* journal.log(`${workflow} run ${id}: the head's required checks are success`)
  }).pipe(failedAt('checks'))

/**
 * The base's other required checks (read in `prepare`), waited for on the head before the landing:
 * read every poll until each passes; one red fails the gate, naming it; one still pending at
 * `requiredCap` fails it too, and one that never reported at all at `missingCap` (a workflow its
 * `paths:` filter skipped never reports). Each change of their states is said (the entry's log and
 * history; `/api/status` shows them). None required: nothing to wait for.
 */
export const requiredChecks = (request: GateRequest) =>
  Effect.gen(function* () {
    const journal = yield* Journal
    const env = yield* GateEnv
    const first = (yield* journal.facts).requiredChecks ?? []

    if (first.length === 0) return

    yield* journal.stage('required')

    const start = yield* Clock.currentTimeMillis
    const deadline = start + Duration.toMillis(env.timings.requiredCap)
    // A check that never reported gets a short limit of its own (a `paths:` filter skipped it).
    const missingDeadline = start + Duration.toMillis(env.timings.missingCap)

    let known = describeRequired(first)

    for (;;) {
      const states = yield* untilDeadline(
        readRequired(request.repo, request.head, checksOf(first)),
        deadline
      )

      const said = describeRequired(states)

      if (said !== known) {
        known = said
        yield* journal.record({ requiredChecks: states })
        yield* journal.log(`required checks: ${said}`)
      }

      const red = states.filter(each => each.state === 'failure')

      if (red.length > 0) {
        return yield* fail('required', `required check ${describeRequired(red)} failed on the head`)
      }

      const waiting = states.filter(each => each.state !== 'success')

      if (waiting.length === 0) {
        yield* journal.log(`required checks passed: ${said}`)

        return
      }

      const now = yield* Clock.currentTimeMillis
      const missing = states.filter(each => each.state === 'missing')

      if (missing.length > 0 && now >= missingDeadline) {
        const names = missing.map(each => each.name).join(', ')

        return yield* fail('required', `${names} never reported on the head (${neverReportedHint})`)
      }

      if (now >= deadline) {
        return yield* fail(
          'required',
          [
            `required check ${describeRequired(waiting)} not passed`,
            `${Duration.format(env.timings.requiredCap)} into the wait`
          ].join(' ')
        )
      }

      yield* Effect.sleep(env.timings.poll)
    }
  }).pipe(failedAt('required'))

// GitHub reads a status it was just given a few seconds late (an immediate merge is refused as
// blocked): a 405 is tried again, for that lag alone (the other required checks are waited for
// before, `requiredChecks`); a 409 is a head that moved.
const isNotYetMergeable = (error: GitHubError) =>
  error instanceof GitHubRequestFailed && error.status === 405

/**
 * Whether what landed is what was gated: the squash commit's tree is the gated merge's. Never
 * fails: a check it cannot make is `Unverified`, saying why (the PR merged all the same).
 */
export const verifyLanded = (request: GateRequest, prepared: Prepared, sha: Sha) =>
  Effect.gen(function* () {
    const git = yield* Git
    const env = yield* GateEnv
    const dir = env.mirror(request.repo)

    // The squash commit through main (which may have moved on since). Right after the merge,
    // GitHub's git side may not serve it yet: fetched again, up to five times `landedSpacing`
    // apart (30 s), before the check is given up as unverified.
    const landed = yield* git
      .fetch(dir, [
        `+refs/heads/${prepared.config.base}:refs/remotes/origin/${prepared.config.base}`
      ])
      .pipe(
        Effect.andThen(git.treeOf(dir, sha)),
        Effect.retry({ schedule: Schedule.spaced(env.timings.landedSpacing), times: 5 })
      )

    const gated = yield* git.treeOf(dir, prepared.merge)

    if (landed !== gated) return Verification.cases.TreeMismatch.make({ landed, gated })

    // The same tree on the gated base: what the gate tested, on the history it tested it on.
    const parent = Option.getOrNull(yield* git.resolve(dir, `${sha}^1`))

    return parent === prepared.base
      ? Verification.cases.Verified.make({})
      : Verification.cases.BaseMismatch.make({ landed: parent, gated: prepared.base })
  }).pipe(
    Effect.catch(error =>
      Effect.succeed(Verification.cases.Unverified.make({ reason: describe(error) }))
    )
  )

/**
 * The merge: the base's tip still the one gated (TIP MOVED), the head still the one reviewed (HEAD
 * MOVED), then the review status and the squash, matched to the head, with the gate run in its
 * trailer. A dry run stops before marking ready, the status and the merge, saying what it would
 * write. A resumed gate whose PR already merged (recorded, or seen on GitHub) does not merge again.
 */
export const land = (request: GateRequest, prepared: Prepared, run: number) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const journal = yield* Journal
    const env = yield* GateEnv
    const facts = yield* journal.facts
    const { config } = prepared

    yield* journal.stage('landing')

    if (facts.merged !== undefined) return facts.merged

    // The landing's reads and writes wait out GitHub failures that pass, a few minutes at most.
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(env.timings.landCap)
    const pull = yield* untilDeadline(github.pullRequest(request.repo, request.pr), deadline)

    // Merged by this gate before it stopped (the fact was not written yet).
    if (pull.merged && pull.merge_commit_sha !== null && pull.head.sha === request.head) {
      yield* journal.record({ merged: pull.merge_commit_sha })
      yield* journal.log(`#${request.pr} already merged as ${pull.merge_commit_sha} (resumed)`)

      return pull.merge_commit_sha
    }

    yield* tipUnmoved(request.repo, prepared, deadline)

    if (pull.state !== 'open' || pull.head.sha !== request.head) {
      return yield* refuse(
        'HEAD_MOVED',
        [
          `#${request.pr} is ${pull.state} at ${pull.head.sha}, not open at ${request.head}:`,
          'review its head, then queue it again'
        ].join(' ')
      )
    }

    const title = mergeTitle(pull.title, request.pr)
    const message = mergeMessage(pull.body, config.trailer, run)

    if (pull.draft) {
      yield* untilDeadline(github.markReady(request.repo, pull.node_id), deadline)
      yield* journal.log(`#${request.pr} marked ready for review`)
    }

    if (config.reviewStatus !== null) {
      const status = github.createStatus(request.repo, request.head, {
        state: 'success',
        context: config.reviewStatus,
        description: prepared.review
      })

      yield* untilDeadline(status, deadline).pipe(
        Effect.catch(error =>
          fail('landing', `could not set the ${config.reviewStatus} status: ${error.message}`)
        )
      )
      yield* journal.record({ reviewSet: true, reviewContext: config.reviewStatus })
    }

    const put = github
      .merge(request.repo, request.pr, {
        sha: request.head,
        method: config.mergeMethod,
        title,
        message
      })
      .pipe(
        Effect.retry({
          while: isNotYetMergeable,
          schedule: Schedule.spaced(env.timings.mergeSpacing),
          times: env.timings.mergeTries - 1
        })
      )

    // A merge refused unsent (the rate limit, the budget) is sent again; one with no answer (or a
    // 5xx) may have merged, and is never sent again blindly: the PR says whether it did.
    const sha = yield* untilDeadline(put, deadline, isUnsent).pipe(
      Effect.map(result => result.sha),
      Effect.catchIf(isTransient, error => mergedAnyway(request, error)),
      Effect.catchTag(
        'GitHubRequestFailed',
        (error): Effect.Effect<never, GateStop | GitHubRequestFailed> =>
          error.status === 409
            ? refuse(
                'HEAD_MOVED',
                [
                  `#${request.pr}'s head moved as it was merged: review the new head, then queue`,
                  'it again'
                ].join(' ')
              )
            : Effect.fail(error)
      )
    )

    yield* journal.record({ merged: sha })
    yield* journal.log(`#${request.pr} merged as ${sha}`)

    return sha
  }).pipe(failedAt('landing'))

/**
 * After a merge whose answer was lost (`error`): the PR read again (failures that pass waited out
 * for the timings' `landCap`). Merged at the gated head, its squash commit is the merge's; else
 * `error` stands, the merge not sent again.
 */
const mergedAnyway = (request: GateRequest, error: GitHubError) =>
  Effect.gen(function* () {
    const github = yield* GitHub
    const journal = yield* Journal
    const env = yield* GateEnv
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(env.timings.landCap)

    yield* journal.log(`merge: ${describe(error)}; reading #${request.pr} to see if it merged`)

    const pull = yield* untilDeadline(github.pullRequest(request.repo, request.pr), deadline)

    if (pull.merged && pull.merge_commit_sha !== null && pull.head.sha === request.head) {
      return pull.merge_commit_sha
    }

    return yield* Effect.fail(error)
  })

/**
 * Once merged, the outcome is `Merged`: the squash commit checked against the gated merge
 * (`verification`), whatever that check finds or fails to find.
 */
export const landed = (request: GateRequest, prepared: Prepared, sha: Sha, run: number) =>
  Effect.gen(function* () {
    const journal = yield* Journal

    yield* journal.stage('merged')

    const verification = yield* verifyLanded(request, prepared, sha)

    yield* Verification.match(verification, {
      Verified: () => journal.log(`${prepared.config.base}'s commit ${sha} has the gated tree`),
      TreeMismatch: ({ landed: tree, gated }) =>
        journal.log(
          [
            `TREE MISMATCH: ${sha}'s tree ${tree} is not the gated merge's ${gated}:`,
            `#${request.pr} merged, but not what was gated`
          ].join(' ')
        ),
      BaseMismatch: ({ landed: parent, gated }) =>
        journal.log(
          [
            `LANDED ON ANOTHER BASE: ${sha}'s parent ${parent ?? '(none)'} is not the gated base`,
            `${gated}: #${request.pr} merged with the gated tree, on history the gate did not test`
          ].join(' ')
        ),
      Unverified: ({ reason }) => journal.log(`merged as ${sha}, unverified: ${reason}`)
    })

    return merged.make({ sha, gateRun: run, verification })
  })
