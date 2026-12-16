import { Effect, Match, Schema } from 'effect'
import type { GitFailed } from '../git/git.ts'
import type { GitHubError } from '../github/errors.ts'
import { failed, GateOutcome, refused } from './model.ts'
import type { GateStage, RefusalReason } from './model.ts'

/** A step ended the gate: `outcome` says how (a refusal, or a failure at a stage). */
export class GateStop extends Schema.TaggedError<GateStop>()('GateStop', {
  outcome: GateOutcome
}) {}

/** Ends the gate as refused. */
export const refuse = (reason: RefusalReason, detail: string) =>
  Effect.fail(new GateStop({ outcome: refused.make({ reason, detail }) }))

/**
 * What to do after a gate failed at `stage` (said after its detail). From `merged` on the pull
 * request is merged, and queueing it again is refused (NOT_OPEN): what is left is the deploy.
 */
export const nextAfter = (stage: GateStage) =>
  Match.value(stage).pipe(
    Match.whenOr('queued', 'preparing', () =>
      [
        "see the entry's log (merge-queue log with the entry's id, which merge-queue queue lists),",
        'then queue it again'
      ].join(' ')
    ),
    Match.when(
      'gate',
      () => 'see the run on GitHub; fix, push, review, queue again (a flake: queue again)'
    ),
    Match.when('checks', () => 'see the gate-status run on GitHub, then queue it again'),
    Match.when(
      'required',
      () => "see the check on the PR's head on GitHub (re-run it if it flaked), then queue it again"
    ),
    Match.when(
      'landing',
      () => 'see the pull request on GitHub; if it is still open, queue it again'
    ),
    Match.whenOr('merged', 'deploy', 'done', () =>
      [
        "the pull request is merged (queueing it again is refused): see main's push run on GitHub;",
        'rerun its deploy there, or fix forward in a new pull request'
      ].join(' ')
    ),
    Match.exhaustive
  )

/** Ends the gate as failed at `stage`, saying what to do next. */
export const fail = (stage: GateStage, detail: string) =>
  Effect.fail(
    new GateStop({ outcome: failed.make({ stage, detail: `${detail}: ${nextAfter(stage)}` }) })
  )

/** What a GitHub or git failure says, as one line. */
export const describe = (error: GitHubError | GitFailed) =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      GitHubRequestFailed: failure =>
        [
          `GitHub answered ${failure.status}`,
          `to ${failure.method} ${failure.path}: ${failure.message}`
        ].join(' '),
      GitHubUnreachable: failure =>
        `GitHub unreachable (${failure.method} ${failure.path}): ${failure.message}`,
      GitHubUnexpected: failure =>
        `GitHub's answer to ${failure.method} ${failure.path} was unreadable: ${failure.message}`,
      GitHubRateLimited: failure =>
        `GitHub's rate limit: no request before ${new Date(failure.until).toISOString()}`,
      GitHubBudgetExhausted: failure =>
        [
          `merge-queue's GitHub budget (${failure.used}/${failure.budget} an hour) is spent: it`,
          'goes on when the hour turns'
        ].join(' '),
      GitHubTokenUnavailable: failure => `no GitHub token: ${failure.message}`,
      GitFailed: failure =>
        `git ${failure.args.join(' ')} failed (${failure.exitCode}): ${failure.message}`
    })
  )

/** A GitHub or git failure during `stage` ends the gate as failed there. */
export const failedAt =
  (stage: GateStage) =>
  <A, R>(effect: Effect.Effect<A, GitHubError | GitFailed | GateStop, R>) => {
    const failHere = (error: GitHubError | GitFailed) => fail(stage, describe(error))

    return effect.pipe(
      Effect.catchTags({
        GitHubRequestFailed: failHere,
        GitHubUnreachable: failHere,
        GitHubUnexpected: failHere,
        GitHubRateLimited: failHere,
        GitHubBudgetExhausted: failHere,
        GitHubTokenUnavailable: failHere,
        GitFailed: failHere
      })
    )
  }
