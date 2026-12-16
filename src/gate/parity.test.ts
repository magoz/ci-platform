import { assert, describe, expect, it } from '@effect/vitest'
import { join } from 'node:path'
import { Effect, Option } from 'effect'
import type { Commit } from '../github/types.ts'
import { Sha, StatusDescription } from '../github/types.ts'
import { branchKey, pullKey } from '../github/testing/fake-github.ts'
import type { FakeWorld } from '../github/testing/fake-github.ts'
import { runFixture } from '../github/testing/fixtures.ts'
import { runGate } from './gate.ts'
import { GateOutcome } from './model.ts'
import { parity } from './parity.ts'
import { git, makeScenario, repo, runScenario } from './testing/scenario.ts'
import type { Scenario } from './testing/scenario.ts'

/** A commit as GitHub's API reads it, from origin's own. */
const apiCommit = (scenario: Scenario, sha: string): Commit => ({
  sha: Sha.make(sha),
  commit: {
    tree: { sha: Sha.make(git(scenario.origin, 'rev-parse', `${sha}^{tree}`)) },
    message: git(scenario.origin, 'log', '-1', '--format=%B', sha)
  },
  parents: git(scenario.origin, 'rev-list', '--parents', '-n', '1', sha)
    .split(' ')
    .slice(1)
    .map(each => ({ sha: Sha.make(each) }))
})

/**
 * tm.sh's gate of #5 in origin: the head merged `--no-ff` into `base`, its tree `tree` (the
 * merge's own when none), on `gate/pr-5` when `branch`. Its id.
 */
const tmGate = (scenario: Scenario, base: string, tree?: string) => {
  const work = join(scenario.root, 'tm')

  git(scenario.root, 'clone', '--quiet', scenario.origin, work)
  git(work, 'fetch', '--quiet', 'origin', 'refs/pull/5/head:pr5')
  git(work, 'checkout', '--quiet', '-B', 'gate', base)
  git(work, 'merge', '--quiet', '--no-ff', '--no-edit', 'pr5')

  const merged = git(work, 'rev-parse', 'HEAD')

  const gate =
    tree === undefined
      ? merged
      : git(work, 'commit-tree', tree, '-p', base, '-p', scenario.head, '-m', 'tm gate')

  git(work, 'push', '--quiet', 'origin', `${gate}:refs/heads/gate/pr-5`)

  return gate
}

/** The world with tm.sh's gate commit known to GitHub (and on its branch when `branch`). */
const withTm = (scenario: Scenario, world: FakeWorld, gate: string, branch: boolean) => ({
  ...world,
  commits: new Map(world.commits).set(gate, apiCommit(scenario, gate)),
  branches: branch
    ? new Map(world.branches).set(branchKey(repo, 'gate/pr-5'), Sha.make(gate))
    : world.branches
})

/** A dry gate of the scenario's request: its outcome, which must have passed. */
const dryRun = (scenario: Scenario) =>
  Effect.gen(function* () {
    const { services } = yield* runScenario(scenario)

    const outcome = yield* runGate({ ...scenario.request, dry: true }).pipe(
      Effect.provide(services)
    )

    assert(GateOutcome.guards.DryPassed(outcome), 'the dry gate passed')

    return outcome
  })

/** The parity, over `world`. */
const compare = (
  scenario: Scenario,
  world: FakeWorld,
  dry: Effect.Success<ReturnType<typeof dryRun>>,
  tmRun: Option.Option<number> = Option.none()
) =>
  Effect.gen(function* () {
    const { services } = yield* runScenario({ ...scenario, world })

    return yield* parity({ ...scenario.request, dry: true }, dry, tmRun).pipe(
      Effect.provide(services)
    )
  })

describe('parity', () => {
  it.live(
    "matches tm.sh's gate on its branch: the tree, then the review and squash once merged",
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()
        const dry = yield* dryRun(scenario)
        const gate = tmGate(scenario, scenario.base)
        const gating = withTm(scenario, scenario.world, gate, true)

        const before = yield* compare(scenario, gating, dry)

        expect(before.tmGate).toMatchObject({ sha: gate, base: scenario.base, source: 'branch' })
        expect(before.tree).toEqual({ result: 'match', tm: dry.tree, mergeQueue: dry.tree })
        expect(before.review.result).toBe('unknown')
        expect(before.title).toEqual({ result: 'unknown', note: 'not merged yet' })

        // tm.sh set its review status and merged: the squash names its run in the trailer.
        const squash = Sha.make('5'.repeat(40))
        const pull = gating.pulls.get(pullKey(repo, 5))

        assert(pull !== undefined, 'the pull request is there')

        const merged: FakeWorld = {
          ...gating,
          pulls: new Map([
            [pullKey(repo, 5), { ...pull, state: 'closed', merged: true, merge_commit_sha: squash }]
          ]),
          commits: new Map(gating.commits).set(squash, {
            sha: squash,
            commit: {
              tree: { sha: dry.tree },
              message: `${dry.title}\n\n${dry.summary}\n\nGate-Run: 77`
            },
            parents: [{ sha: scenario.base }]
          }),
          statuses: [
            {
              repo,
              sha: scenario.head,
              state: 'success',
              context: 'review',
              description: StatusDescription.make(scenario.request.review)
            }
          ]
        }

        const after = yield* compare(scenario, merged, dry)

        // The PR's title changed since the dry gate: the difference says so.
        const renamed = yield* compare(
          scenario,
          {
            ...merged,
            pulls: new Map([
              [
                pullKey(repo, 5),
                {
                  ...pull,
                  state: 'closed',
                  merged: true,
                  merge_commit_sha: squash,
                  title: 'Renamed'
                }
              ]
            ]),
            commits: new Map(merged.commits).set(squash, {
              sha: squash,
              commit: {
                tree: { sha: dry.tree },
                message: `Renamed (#5)\n\n${dry.summary}\n\nGate-Run: 77`
              },
              parents: [{ sha: scenario.base }]
            })
          },
          dry
        )

        expect(renamed.title).toEqual({
          result: 'differ',
          tm: 'Renamed (#5)',
          mergeQueue: dry.title,
          note: `the PR's title is now "Renamed (#5)"`
        })

        expect(after.tmGate?.run).toBe(77)
        expect([
          after.tree.result,
          after.review.result,
          after.title.result,
          after.body.result
        ]).toEqual(['match', 'match', 'match', 'match'])
      })
  )

  it.live(
    "says when tm.sh's tree differs, and builds merge-queue's merge on tm.sh's own base",
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()
        const dry = yield* dryRun(scenario)
        const older = git(scenario.origin, 'rev-parse', `${scenario.base}^`)

        // tm.sh gated on main's earlier tip: merge-queue's merge on that tip is the one compared.
        const onOlder = tmGate(scenario, older)

        const report = yield* compare(
          scenario,
          withTm(scenario, scenario.world, onOlder, true),
          dry
        )

        expect(report.tmGate?.base).toBe(older)
        expect(report.tree.result).toBe('match')
        expect(report.tree.mergeQueue).not.toBe(dry.tree)

        // A gate commit whose tree is not the merge's.
        const scenario2 = makeScenario()
        const dry2 = yield* dryRun(scenario2)
        const wrongTree = git(scenario2.origin, 'rev-parse', `${scenario2.base}^{tree}`)
        const wrong = tmGate(scenario2, scenario2.base, wrongTree)

        const differs = yield* compare(
          scenario2,
          withTm(scenario2, scenario2.world, wrong, true),
          dry2
        )

        expect(differs.tree).toEqual({ result: 'differ', tm: wrongTree, mergeQueue: dry2.tree })
      })
  )

  it.live("finds tm.sh's gate by its status file's run when its branch is gone; else says so", () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const dry = yield* dryRun(scenario)
      const gate = tmGate(scenario, scenario.base)
      const run = runFixture(repo, 88, 'verify.yml', { head_sha: Sha.make(gate) })

      const world: FakeWorld = {
        ...withTm(scenario, scenario.world, gate, false),
        runs: new Map([[88, run]])
      }

      const byRun = yield* compare(scenario, world, dry, Option.some(88))

      expect(byRun.tmGate).toMatchObject({ sha: gate, source: 'status', run: 88 })
      expect(byRun.tree.result).toBe('match')

      const none = yield* compare(scenario, scenario.world, dry)

      expect(none.tmGate).toBeUndefined()
      expect(none.tree.result).toBe('unknown')

      // A gate branch of another head (tm.sh gating a later push) is not this gate's.
      const other = git(
        scenario.origin,
        'commit-tree',
        `${scenario.base}^{tree}`,
        '-p',
        scenario.base,
        '-p',
        `${scenario.base}^`,
        '-m',
        'other'
      )

      const stale = yield* compare(scenario, withTm(scenario, scenario.world, other, true), dry)

      expect(stale.tmGate).toBeUndefined()

      // The status file's run of another head (tm.sh gated a later push): said, not compared.
      const otherRun = runFixture(repo, 89, 'verify.yml', { head_sha: Sha.make(other) })

      const elsewhere = yield* compare(
        scenario,
        {
          ...withTm(scenario, scenario.world, other, false),
          runs: new Map([[89, otherRun]])
        },
        dry,
        Option.some(89)
      )

      expect(elsewhere.tmGate).toMatchObject({ sha: other, source: 'status' })
      expect(elsewhere.tree).toEqual({
        result: 'unknown',
        note: [
          `tm.sh gated ${git(scenario.origin, 'rev-parse', `${scenario.base}^`)},`,
          `not ${scenario.head}`
        ].join(' ')
      })
    })
  )

  it.live(
    "compares a reused PR run's PR by its squash; says so before it merged, and a run of no merge",
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()
        const dry = yield* dryRun(scenario)

        // tm.sh outside gate-only mode: the trailer names the PR's own run, of the head itself.
        const own = runFixture(repo, 90, 'verify.yml', { head_sha: Sha.make(scenario.head) })
        const pull = scenario.world.pulls.get(pullKey(repo, 5))

        assert(pull !== undefined, 'the pull request is there')

        const reusing: FakeWorld = {
          ...scenario.world,
          commits: new Map(scenario.world.commits).set(
            scenario.head,
            apiCommit(scenario, scenario.head)
          ),
          runs: new Map([[90, own]])
        }

        const before = yield* compare(scenario, reusing, dry, Option.some(90))

        expect(before.tmGate).toMatchObject({ sha: scenario.head, source: 'status', run: 90 })
        expect(before.tree).toEqual({
          result: 'unknown',
          note: [
            "tm.sh reused the PR's own run 90 (no gate merge), and the PR has not merged yet:",
            'nothing to compare the tree with'
          ].join(' ')
        })

        /** The world once tm.sh squash-merged the PR as `squash`, its tree `tree`. */
        const mergedAs = (squash: Sha, tree: Sha): FakeWorld => ({
          ...reusing,
          pulls: new Map([
            [pullKey(repo, 5), { ...pull, state: 'closed', merged: true, merge_commit_sha: squash }]
          ]),
          commits: new Map(reusing.commits).set(squash, {
            sha: squash,
            commit: {
              tree: { sha: tree },
              message: `${dry.title}\n\n${dry.summary}\n\nGate-Run: 90`
            },
            parents: [{ sha: scenario.base }]
          })
        })

        const squash = Sha.make('6'.repeat(40))
        const after = yield* compare(scenario, mergedAs(squash, dry.tree), dry)
        const reused = "tm.sh reused the PR's own run 90 (no gate merge)"
        const note = `${reused}: compared with the squash ${squash} on ${scenario.base}`

        // Compared on the squash's parent, which the report names as the base.
        expect(after.tmGate).toMatchObject({ source: 'trailer', run: 90, base: scenario.base })
        expect(after.tree).toEqual({ result: 'match', tm: dry.tree, mergeQueue: dry.tree, note })

        const baseTree = Sha.make(git(scenario.origin, 'rev-parse', `${scenario.base}^{tree}`))
        const other = yield* compare(scenario, mergedAs(squash, baseTree), dry)

        expect(other.tree).toEqual({ result: 'differ', tm: baseTree, mergeQueue: dry.tree, note })

        // A run of a commit that merges nothing and is not the head (main's tip).
        const tipRun = runFixture(repo, 91, 'verify.yml', { head_sha: Sha.make(scenario.base) })

        const ofTip = yield* compare(
          scenario,
          {
            ...scenario.world,
            commits: new Map(scenario.world.commits).set(
              scenario.base,
              apiCommit(scenario, scenario.base)
            ),
            runs: new Map([[91, tipRun]])
          },
          dry,
          Option.some(91)
        )

        expect(ofTip.tree).toEqual({
          result: 'unknown',
          note: `tm.sh's run 91 tested ${scenario.base}, which is no merge of a head`
        })
      })
  )

  it.live(
    "holds a single-commit PR's squash under that commit's subject as expected, else differs",
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()
        const dry = yield* dryRun(scenario)
        const gate = tmGate(scenario, scenario.base)
        const pull = scenario.world.pulls.get(pullKey(repo, 5))

        assert(pull !== undefined, 'the pull request is there')

        const head = apiCommit(scenario, scenario.head)
        const headSubject = head.commit.message.split('\n')[0] ?? ''
        const squash = Sha.make('7'.repeat(40))

        /** tm.sh's squash titled `title`, of a PR of `commits` commits. */
        const squashed = (title: string, commits: number): FakeWorld => {
          const gating = withTm(scenario, scenario.world, gate, true)

          return {
            ...gating,
            pulls: new Map([
              [
                pullKey(repo, 5),
                { ...pull, state: 'closed', merged: true, merge_commit_sha: squash, commits }
              ]
            ]),
            commits: new Map(gating.commits).set(scenario.head, head).set(squash, {
              sha: squash,
              commit: {
                tree: { sha: dry.tree },
                message: `${title}\n\n${dry.summary}\n\nGate-Run: 77`
              },
              parents: [{ sha: scenario.base }]
            })
          }
        }

        const bySubject = `${headSubject} (#5)`

        expect(bySubject).not.toBe(dry.title)

        const single = yield* compare(scenario, squashed(bySubject, 1), dry)

        expect(single.title).toEqual({
          result: 'expected',
          tm: bySubject,
          mergeQueue: dry.title,
          note: "GitHub's single-commit subject (tm.sh passes no title)"
        })

        // Two commits: GitHub would have used the PR's title, so the subject is a real difference.
        const two = yield* compare(scenario, squashed(bySubject, 2), dry)

        expect(two.title.result).toBe('differ')

        // One commit, but a title that is neither: a difference.
        const other = yield* compare(scenario, squashed('Something else (#5)', 1), dry)

        expect(other.title.result).toBe('differ')
      })
  )
})
