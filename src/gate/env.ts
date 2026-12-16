import { Context, Duration } from 'effect'
import type { Effect } from 'effect'
import type { Identity } from '../git/git.ts'
import type { RepoName } from '../github/types.ts'

/** How long the gate waits for each thing, and how often it looks. */
export type GateTimings = {
  /** Between two looks at a run in progress. */
  readonly poll: Duration.Duration
  /** For a dispatched run to appear in the list (when GitHub did not name it). */
  readonly findRun: Duration.Duration
  /** From the dispatch to the machine admitting the run (its first full job starting). */
  readonly queueCap: Duration.Duration
  /** From the admission to the run's end. */
  readonly runCap: Duration.Duration
  /**
   * A run still pending with no job this long after its dispatch is stuck (GitHub's concurrency
   * group holding it: only a new run helps), not queued for the machine.
   */
  readonly stuckCap: Duration.Duration
  /** For the gate-status run to end. */
  readonly checksCap: Duration.Duration
  /** For main's push run (the deploy) to end. */
  readonly deployCap: Duration.Duration
  /**
   * For the landing's reads and writes through GitHub failures that pass (the rate limit, no
   * answer, a 5xx), from the landing's start; and for the read after a merge whose answer was lost.
   */
  readonly landCap: Duration.Duration
  /**
   * How long after a dispatch a run (or its jobs) GitHub answers 404 for is not there yet rather
   * than gone: GitHub's run endpoints catch up with a dispatch after a few seconds (#848, 4 s).
   * Past it, or once the run was read, a 404 is an answer.
   */
  readonly notFoundGrace: Duration.Duration
  /** How long a cancel gets to take before the run is read back (and force-cancelled if not). */
  readonly cancelSettle: Duration.Duration
  /**
   * After a merge, between fetches of main until it holds the squash (GitHub's git side catches up
   * with its API): six tries, so at most five of these.
   */
  readonly landedSpacing: Duration.Duration
  /**
   * For the base's other required checks (`src/gate/required.ts`) to pass on the head, from the
   * landing's wait for them: one still pending or missing then fails the gate, naming it.
   */
  readonly requiredCap: Duration.Duration
  /**
   * For a required check that has not reported at all on the head (`missing`), from the same
   * start: a workflow its `paths:` filter skipped never reports, and GitHub blocks the merge until
   * it does, so waiting the whole `requiredCap` for it helps nobody.
   */
  readonly missingCap: Duration.Duration
  /**
   * A merge GitHub refuses as not yet mergeable (405): only its read-after-write lag, the ruleset
   * still reading a status just set (the gate's review); a pending required check is waited for
   * before (`requiredCap`).
   */
  readonly mergeTries: number
  readonly mergeSpacing: Duration.Duration
}

export const defaultTimings: GateTimings = {
  poll: Duration.seconds(20),
  findRun: Duration.minutes(2),
  queueCap: Duration.hours(4),
  runCap: Duration.minutes(90),
  stuckCap: Duration.minutes(10),
  checksCap: Duration.minutes(10),
  deployCap: Duration.minutes(60),
  landCap: Duration.minutes(5),
  notFoundGrace: Duration.minutes(2),
  cancelSettle: Duration.seconds(10),
  landedSpacing: Duration.seconds(6),
  requiredCap: Duration.minutes(30),
  missingCap: Duration.minutes(2),
  mergeTries: 6,
  mergeSpacing: Duration.seconds(10)
}

export type GateEnvironment = {
  /** The bare repository `merge-queue` keeps for `repo` (its own: never a person's checkout). */
  readonly mirror: (repo: RepoName) => string
  /** Where `merge-queue` fetches `repo` from and pushes its gate branch to (SSH on box). */
  readonly remote: (repo: RepoName) => string
  /** Who the gate's merge commits are by. */
  readonly identity: Identity
  readonly timings: GateTimings
  /**
   * The box listener's set tag (its `config.env`'s `CI_LISTENER_SET_TAG`: `<repo>-<tag>-<class>`),
   * read when a gate waits for its run; none (production) is no tag.
   */
  readonly listenerSetTag?: Effect.Effect<string> | undefined
  readonly denial?: (repo: RepoName, id: number, now: number) => string | undefined
}

/** Where the gate keeps its repositories, how it reaches GitHub's, and its waits. */
export class GateEnv extends Context.Service<GateEnv, GateEnvironment>()('@merge-queue/GateEnv') {}

/** The gate branch of pull request `pr`. */
export const gateBranch = (pr: number) => `gate/pr-${pr}`
