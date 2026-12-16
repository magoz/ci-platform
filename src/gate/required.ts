import { Effect } from 'effect'
import { GitHub } from '../github/api.ts'
import type { CheckRun, CommitStatusRead, RepoName, RequiredCheck, Sha } from '../github/types.ts'
import type { RepoConfig } from './config.ts'
import type { GateFacts } from './model.ts'

/**
 * The checks the base's rules require beyond the gate's own (catalog's `districts-release`: a
 * check run its pull request's own workflow reports, on GitHub's runners). The gate provides its
 * `requiredJobs`' statuses (gate-status) and its `reviewStatus`; any other required check it reads
 * on the head: one red before the gate run refuses the merge (no run spent on it), and one pending
 * before the landing is waited for (a merge GitHub would refuse otherwise).
 */

export type RequiredCheckState = NonNullable<GateFacts['requiredChecks']>[number]

/** The rules' required checks the gate does not provide itself, each context once. */
export const extraRequired = (
  config: RepoConfig,
  rules: ReadonlyArray<RequiredCheck>
): ReadonlyArray<RequiredCheck> => {
  const own = new Set([
    ...config.requiredJobs,
    ...(config.reviewStatus === null ? [] : [config.reviewStatus])
  ])

  return rules.filter(
    (check, at) =>
      !own.has(check.context) && rules.findIndex(each => each.context === check.context) === at
  )
}

/** Conclusions GitHub counts as passing for a required check. */
const passing = new Set(['success', 'neutral', 'skipped'])

const urlOf = (run: CheckRun) =>
  run.html_url === undefined || run.html_url === null ? '' : ` (${run.html_url})`

/**
 * A required check's state on a commit: its latest check run of that name (of the app the rule
 * names, when it names one), else, when the rule names no app, its latest commit status of that
 * context; `missing` when neither reported yet. A check run completed with success, neutral or
 * skipped passes; any other conclusion is a failure; not completed, pending. A status: success,
 * pending, else a failure.
 */
export const stateOf = (
  check: RequiredCheck,
  runs: ReadonlyArray<CheckRun>,
  statuses: ReadonlyArray<CommitStatusRead>
): RequiredCheckState => {
  const base = { name: check.context, integrationId: check.integrationId }

  const run = runs
    .filter(
      each =>
        each.name === check.context &&
        (check.integrationId === null || each.app?.id === check.integrationId)
    )
    .toSorted((left, right) => right.id - left.id)[0]

  if (run !== undefined) {
    if (run.status !== 'completed')
      return { ...base, state: 'pending', detail: `${run.status}${urlOf(run)}` }

    return passing.has(run.conclusion ?? '')
      ? { ...base, state: 'success' }
      : { ...base, state: 'failure', detail: `${run.conclusion ?? 'no conclusion'}${urlOf(run)}` }
  }

  // A status only when the rule names no app: one from another source would not satisfy it (and
  // the merge would meet a 405). Newest first: the first of the context is its current state.
  const status =
    check.integrationId === null ? statuses.find(each => each.context === check.context) : undefined

  if (status === undefined) return { ...base, state: 'missing' }

  if (status.state === 'success') return { ...base, state: 'success' }

  if (status.state === 'pending') return { ...base, state: 'pending' }

  return {
    ...base,
    state: 'failure',
    detail: `${status.state}${status.description === null ? '' : `: ${status.description}`}`
  }
}

/** The required checks' states on `sha` now. */
export const readRequired = (
  repo: RepoName,
  sha: Sha,
  checks: ReadonlyArray<Pick<RequiredCheck, 'context' | 'integrationId'>>
) =>
  Effect.gen(function* () {
    const github = yield* GitHub

    if (checks.length === 0) return []

    const statuses = yield* github.statuses(repo, sha)

    return yield* Effect.forEach(checks, check =>
      Effect.map(github.checkRuns(repo, sha, check.context), runs => stateOf(check, runs, statuses))
    )
  })

/** The states as one phrase: `districts-release pending, other success`. */
export const describeRequired = (states: ReadonlyArray<RequiredCheckState>) =>
  states
    .map(
      each => `${each.name} ${each.state}${each.detail === undefined ? '' : ` (${each.detail})`}`
    )
    .join(', ')

/**
 * Why a required check that never reported blocks the merge (said at `prepare`, and when the gate
 * gives up on it).
 */
export const neverReportedHint =
  'a workflow skipped by a paths: filter never reports, and GitHub blocks the merge until it does'

/** The checks a state list names, to read again. */
export const checksOf = (states: ReadonlyArray<RequiredCheckState>) =>
  states.map(each => ({ context: each.name, integrationId: each.integrationId }))
