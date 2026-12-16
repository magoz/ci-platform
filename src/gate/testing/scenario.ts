import { BunServices } from '@effect/platform-bun'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duration, Effect, Layer, Option } from 'effect'
import { gitLayer } from '../../git/git.ts'
import type { MergeInput } from '../../github/api.ts'
import { branchKey, emptyWorld, fakeGitHub, pullKey } from '../../github/testing/fake-github.ts'
import type { FakeWorld } from '../../github/testing/fake-github.ts'
import { jobFixture, pullFixture, runFixture } from '../../github/testing/fixtures.ts'
import { GitHubUnreachable } from '../../github/errors.ts'
import { RepoName, Sha } from '../../github/types.ts'
import type { Job, WorkflowRun } from '../../github/types.ts'
import { GateEnv } from '../env.ts'
import type { GateTimings } from '../env.ts'
import { memoryJournal } from '../journal.ts'
import { QuarantineSource } from '../quarantine.ts'
import { fakeQuarantineSource } from './fake-quarantine.ts'
import type { FakeQuarantineWorld } from './fake-quarantine.ts'
import type { GateFacts } from '../model.ts'
import type { GateRequest } from '../request.ts'
import { gateStatusTitle } from '../steps.ts'

// Real git in temporary repositories, never the caller's: no `GIT_*` variable passes.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

/** `git` in `cwd`, its trimmed output. */
export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8'
  }).trim()

export const repo = RepoName.make('acme/web')

/** Short waits: the scenarios run on the wall clock against real git. */
export const fastTimings: GateTimings = {
  poll: Duration.millis(10),
  findRun: Duration.seconds(2),
  queueCap: Duration.seconds(5),
  runCap: Duration.seconds(5),
  stuckCap: Duration.seconds(3),
  checksCap: Duration.seconds(5),
  deployCap: Duration.seconds(5),
  landCap: Duration.seconds(2),
  notFoundGrace: Duration.seconds(1),
  cancelSettle: Duration.millis(10),
  landedSpacing: Duration.millis(20),
  requiredCap: Duration.seconds(2),
  missingCap: Duration.millis(500),
  mergeTries: 3,
  mergeSpacing: Duration.millis(10)
}

/** What a scenario's pull request changes, against main's `a.txt` and `b.txt`. */
export type Change = { readonly file: string; readonly text: string }

/**
 * A world for one scenario: `origin` (bare) with `main` (a.txt, b.txt; then main moves on b.txt)
 * and pull request 5's head (`change`) at `refs/pull/5/head`; the fake GitHub knowing the same;
 * the gate's own mirror. `react` scripts what GitHub does on a dispatch or a merge.
 */
export const makeScenario = (
  change: Change = { file: 'a.txt', text: 'a from #5\n' },
  /** More files of the base (its `.github/merge-queue.json`), by path. */
  baseFiles: Readonly<Record<string, string>> = {}
) => {
  const root = mkdtempSync(join(tmpdir(), 'merge-queue-gate-'))
  const work = join(root, 'work')
  const origin = join(root, 'origin.git')

  git(root, 'init', '--quiet', '-b', 'main', work)
  writeFileSync(join(work, 'a.txt'), 'a\n')
  writeFileSync(join(work, 'b.txt'), 'b\n')

  for (const [path, text] of Object.entries(baseFiles)) {
    mkdirSync(join(work, path, '..'), { recursive: true })
    writeFileSync(join(work, path), text)
  }

  git(work, 'add', '.')
  git(work, 'commit', '--quiet', '-m', 'base')
  const fork = git(work, 'rev-parse', 'HEAD')
  git(work, 'switch', '--quiet', '-c', 'pr5')
  mkdirSync(join(work, change.file, '..'), { recursive: true })
  writeFileSync(join(work, change.file), change.text)
  git(work, 'add', '.')
  git(work, 'commit', '--quiet', '-m', 'pr5')
  const head = Sha.make(git(work, 'rev-parse', 'HEAD'))
  git(work, 'switch', '--quiet', 'main')
  writeFileSync(join(work, 'b.txt'), 'b from main\n')
  git(work, 'commit', '--quiet', '-am', 'main moves')
  const base = Sha.make(git(work, 'rev-parse', 'HEAD'))
  git(root, 'clone', '--quiet', '--bare', work, origin)
  git(origin, 'update-ref', 'refs/pull/5/head', head)

  const world: FakeWorld = {
    ...emptyWorld,
    pulls: new Map([
      [
        pullKey(repo, 5),
        pullFixture(5, head, {
          base: { ref: 'main', sha: Sha.make(fork) },
          body: '## Why\n\nIt does a thing.\n\nMore.'
        })
      ]
    ]),
    branches: new Map([[branchKey(repo, 'main'), base]]),
    variables: new Map([[`${repo}:CI_GATE_ONLY`, '1']])
  }

  /** The gate branch's commit in origin (what the gate pushed). */
  const gateCommit = () => Sha.make(git(origin, 'rev-parse', 'refs/heads/gate/pr-5'))

  /** Whether origin still has the gate branch. */
  const hasGateBranch = () => git(origin, 'for-each-ref', 'refs/heads/gate/').length > 0

  /**
   * A squash of the gate's merge onto main in origin, as GitHub would write it; its id. On the
   * gated base, or (`other`) on a commit pushed to main meanwhile that changed no file (its tree
   * the base's), so the squash's tree is still the gated one.
   */
  const squash = (tree: 'gated' | 'other', onBase: 'gated' | 'other' = 'gated') => {
    const treeId =
      tree === 'gated'
        ? git(origin, 'rev-parse', `${gateCommit()}^{tree}`)
        : git(origin, 'rev-parse', `${base}^{tree}`)

    const parent =
      onBase === 'gated'
        ? base
        : git(origin, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'pushed meanwhile')

    const commit = git(origin, 'commit-tree', treeId, '-p', parent, '-m', 'squash')

    git(origin, 'update-ref', 'refs/heads/main', commit)

    return Sha.make(commit)
  }

  const request: GateRequest = {
    repo,
    pr: 5,
    head,
    review: 'pr-reviewer (ses_x): passed',
    dry: false,
    ciChangesReviewed: false,
    watchDeploy: false
  }

  return { root, origin, head, base, world, gateCommit, hasGateBranch, squash, request }
}

export type Scenario = ReturnType<typeof makeScenario>

/** A verify run of the gate's merge, as the dispatch starts it, with `overrides`. */
export const gateRunFixture = (
  scenario: Scenario,
  id: number,
  overrides: Partial<WorkflowRun> = {}
) =>
  runFixture(repo, id, 'verify.yml', {
    head_sha: scenario.gateCommit(),
    head_branch: 'gate/pr-5',
    ...overrides
  })

/**
 * The verify run's jobs: the light plan, then the three required, all `conclusion`, started now
 * (the gate counts the run's time from its first full job's start).
 */
export const gateJobs = (
  conclusion: string | null,
  failing: ReadonlyArray<string> = []
): ReadonlyArray<Job> => {
  const now = new Date().toISOString()

  return [
    jobFixture(1, 'quarantine-plan', 'success', {
      labels: ['self-hosted', 'box-light'],
      started_at: now
    }),
    ...['static', 'test', 'e2e'].map((name, index) =>
      jobFixture(index + 2, name, failing.includes(name) ? 'failure' : conclusion, {
        started_at: now
      })
    )
  ]
}

export type Reactions = {
  /** The verify run the gate dispatch starts, and its jobs; none starts nothing. */
  readonly gate?: (
    scenario: Scenario
  ) => Option.Option<{ readonly run: WorkflowRun; readonly jobs: ReadonlyArray<Job> }>
  /** What the gate's verify dispatch also changes in the world (main moving). */
  readonly onGate?: (world: FakeWorld) => FakeWorld
  /** The verify dispatch starts its run, but its answer is lost (GitHub unreachable). */
  readonly dispatchLost?: boolean
  /** What the gate-status dispatch also changes in the world (main moving, the head moving). */
  readonly onChecks?: (world: FakeWorld) => FakeWorld
  readonly checksConclusion?: string
  /**
   * GitHub serves the gate-status run only this long after its dispatch (a 404 until then, as
   * #847's 404 on its jobs right after the dispatch); none: at once.
   */
  readonly checksLag?: Duration.Duration
  /** The squash's tree: the gated merge's (as it must be), or another. */
  readonly squashTree?: 'gated' | 'other'
  /** The squash's parent: the gated base (as it must be), or a commit pushed to main meanwhile. */
  readonly squashBase?: 'gated' | 'other'
  /** origin's main shows the squash only this long after the merge answered (GitHub's git side). */
  readonly mainLag?: Duration.Duration
  /** The merge dies (a defect in `merge-queue`, after the review status is set). */
  readonly mergeDies?: boolean
  /** The push run on main the merge starts, for the deploy watch. */
  readonly push?: (sha: Sha) => { readonly run: WorkflowRun; readonly jobs: ReadonlyArray<Job> }
  /** Whether the dispatch names its run (`return_run_details`). */
  readonly named?: boolean
  /** What the quarantine plan reads (`src/gate/quarantine.ts`); nothing unless given. */
  readonly quarantine?: FakeQuarantineWorld
}

/** The gate's environment and services for `scenario`, with `reactions`, and what they record. */
export const runScenario = (
  scenario: Scenario,
  reactions: Reactions = {},
  facts: GateFacts = {},
  timings: GateTimings = fastTimings
) =>
  Effect.gen(function* () {
    let runs = 100

    const fake = yield* fakeGitHub(scenario.world, {
      dispatch: (_repo, workflow, ref, inputs, update) =>
        Effect.gen(function* () {
          if (workflow === 'verify.yml') {
            const started = (
              reactions.gate ??
              (s =>
                Option.some({
                  run: gateRunFixture(s, 0, { status: 'completed', conclusion: 'success' }),
                  jobs: gateJobs('success')
                }))
            )(scenario)

            if (Option.isNone(started)) return Option.none()

            const id = (runs += 1)

            yield* update(current =>
              (reactions.onGate ?? (world => world))({
                ...current,
                runs: new Map(current.runs).set(id, {
                  ...started.value.run,
                  id,
                  created_at: new Date().toISOString()
                }),
                jobs: new Map(current.jobs).set(id, started.value.jobs)
              })
            )

            if (reactions.dispatchLost === true) {
              return yield* new GitHubUnreachable({
                method: 'POST',
                path: 'dispatches',
                message: 'no answer'
              })
            }

            return reactions.named === false ? Option.none() : Option.some(id)
          }

          const id = (runs += 1)

          const run = runFixture(repo, id, workflow, {
            head_branch: ref,
            status: 'completed',
            conclusion: reactions.checksConclusion ?? 'success',
            display_title: gateStatusTitle(Number(inputs.pr), Sha.make(inputs.head ?? '')),
            created_at: new Date().toISOString()
          })

          const appear = update(current =>
            (reactions.onChecks ?? (world => world))({
              ...current,
              runs: new Map(current.runs).set(id, run)
            })
          )

          if (reactions.checksLag === undefined) yield* appear
          else
            yield* Effect.sleep(reactions.checksLag).pipe(Effect.andThen(appear), Effect.forkDetach)

          return reactions.named === false ? Option.none() : Option.some(id)
        }),
      merge: (_repo, _number, _input: MergeInput, update) =>
        Effect.gen(function* () {
          if (reactions.mergeDies === true) return yield* Effect.die(new Error('merge crashed'))

          const sha = scenario.squash(reactions.squashTree ?? 'gated', reactions.squashBase)

          if (reactions.mainLag !== undefined) {
            git(scenario.origin, 'update-ref', 'refs/heads/main', scenario.base)
            yield* Effect.sleep(reactions.mainLag).pipe(
              Effect.andThen(
                Effect.sync(() => git(scenario.origin, 'update-ref', 'refs/heads/main', sha))
              ),
              Effect.forkDetach
            )
          }

          const push = reactions.push?.(sha)

          if (push !== undefined) {
            yield* update(current => ({
              ...current,
              runs: new Map(current.runs).set(push.run.id, push.run),
              jobs: new Map(current.jobs).set(push.run.id, push.jobs)
            }))
          }

          return sha
        })
    })

    const journal = yield* memoryJournal(facts)

    const env = Layer.succeed(GateEnv)({
      mirror: () => join(scenario.root, 'mirror.git'),
      remote: () => scenario.origin,
      identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
      timings
    })

    const services = Layer.mergeAll(
      fake.layer,
      journal.layer,
      env,
      Layer.succeed(QuarantineSource)(fakeQuarantineSource(reactions.quarantine)),
      gitLayer(cleanEnv).pipe(Layer.provide(BunServices.layer))
    )

    return { fake, journal, services }
  })
