import { join } from 'node:path'
import { assert, describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Exit, Fiber, Option } from 'effect'
import { GitHubRateLimited, GitHubRequestFailed, GitHubUnreachable } from '../github/errors.ts'
import { branchKey, pullKey } from '../github/testing/fake-github.ts'
import { jobFixture, runFixture, sha } from '../github/testing/fixtures.ts'
import { Sha } from '../github/types.ts'
import { runGate } from './gate.ts'
import { nextAfter } from './stop.ts'
import {
  fastTimings,
  gateJobs,
  gateRunFixture,
  git,
  makeScenario,
  repo,
  runScenario
} from './testing/scenario.ts'
import type { Reactions, Scenario } from './testing/scenario.ts'
import { dryPassed, failed, GateOutcome, refused, Verification } from './model.ts'
import type { GateFacts } from './model.ts'

/** The gate on `scenario` with `reactions`: its outcome, the GitHub calls, the journal. */
const gate = (scenario: Scenario, reactions: Reactions = {}, facts: GateFacts = {}) =>
  Effect.gen(function* () {
    const { fake, journal, services } = yield* runScenario(scenario, reactions, facts)
    const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))

    return {
      outcome,
      calls: (yield* fake.ledger).map(call => `${call.operation} ${call.args}`),
      world: yield* fake.world,
      lines: yield* journal.lines,
      stages: yield* journal.stages,
      facts: yield* journal.facts
    }
  })

/** `outcome` is a `tag` outcome, with `fields`. */
const expectOutcome = <K extends GateOutcome['_tag']>(
  outcome: GateOutcome,
  tag: K,
  fields: Partial<Extract<GateOutcome, { readonly _tag: K }>> = {}
) => {
  expect(GateOutcome.guards[tag](outcome)).toBe(true)
  expect(outcome).toMatchObject(fields)
}

const operations = (calls: ReadonlyArray<string>) => calls.map(call => call.split(' ')[0])

describe('the gate', () => {
  it.live('merges a green gate run of the exact merge, with its trailer, and cleans up', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const result = yield* gate(scenario)

      expectOutcome(result.outcome, 'Merged', {
        gateRun: 101,
        verification: Verification.cases.Verified.make({})
      })
      expect(result.stages).toEqual(['preparing', 'gate', 'checks', 'landing', 'merged', 'done'])
      expect(result.calls).toContain('dispatch acme/web verify.yml gate/pr-5 {"runner":"box"}')
      expect(result.calls).toContain(
        `dispatch acme/web gate-status.yml main {"pr":"5","head":"${scenario.head}","run":"101"}`
      )
      expect(result.calls).toContain(`createStatus acme/web ${scenario.head} review success`)
      expect(result.calls).toContain(`merge acme/web 5 ${scenario.head} squash`)
      // The gate's merge: main's tip and the head, in that order.
      expect(result.facts.base).toBe(scenario.base)
      // What it dispatched, and on which base: the box queue reads the next gate's stages there.
      expect(result.facts).toMatchObject({ gateWorkflow: 'verify.yml', gateBase: 'main' })
      expect(scenario.hasGateBranch()).toBe(false)
      expect(result.world.statuses.map(status => status.description)).toEqual([
        'pr-reviewer (ses_x): passed'
      ])
    })
  )

  describe('the quarantine list, fixed at the dispatch', () => {
    // A verify workflow that takes the list (the pull request adds it: a CI change, reviewed).
    const verifyWithInputs = [
      'name: verify',
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      '      runner: {type: string}',
      "      quarantine: {type: string, default: ''}",
      "      quarantine-run: {type: string, default: ''}",
      "      quarantine-commit: {type: string, default: ''}",
      'jobs: {}',
      ''
    ].join('\n')

    const listed = {
      version: 1,
      computedAt: '2026-12-09T09:00:00Z',
      runs: 100,
      tests: [
        { runner: 'vitest', suite: 'unit', project: '', file: 'src/a.test.ts', titles: ['a', 'b'] }
      ]
    }

    // main's line landed tree t1 (commit c1), which run 900 (a push to main) tested and listed.
    const trusted = {
      lines: { main: [{ sha: 'c1', tree: 't1', parent: null }] },
      runs: [
        { id: 900, event: 'push', branch: 'main', createdAt: '2026-12-09T09:00:00Z', tree: 't1' }
      ],
      lists: new Map([[900, JSON.stringify(listed)]])
    }

    // The repository opts in (as web's `.github/merge-queue.json` does): the quarantine is off by
    // default.
    const optedIn = {
      '.github/merge-queue.json': JSON.stringify({
        quarantine: { artifact: 'quarantine-list', branchesVariable: 'QUARANTINE_BRANCHES' }
      })
    }

    const withWorkflow = (baseFiles: Readonly<Record<string, string>> = optedIn) => {
      const scenario = makeScenario(
        { file: '.github/workflows/verify.yml', text: verifyWithInputs },
        baseFiles
      )

      return { ...scenario, request: { ...scenario.request, ciChangesReviewed: true } }
    }

    it.live('dispatches the list as inputs, logs every test, records it', () =>
      Effect.gen(function* () {
        const result = yield* gate(withWorkflow(), { quarantine: trusted })

        expectOutcome(result.outcome, 'Merged')
        expect(result.calls).toContain(
          `dispatch acme/web verify.yml gate/pr-5 ${JSON.stringify({
            runner: 'box',
            quarantine: JSON.stringify(listed),
            'quarantine-run': '900',
            'quarantine-commit': 'c1'
          })}`
        )
        expect(result.lines).toContain(
          'quarantine: the list of run 900 (landed as c1), 1 test(s): src/a.test.ts > a > b'
        )
        expect(result.facts.quarantine).toEqual({ applied: true, tests: 1, run: 900, commit: 'c1' })
        expect(result.facts.dispatchInputs?.['quarantine-run']).toBe('900')
      })
    )

    it.live('fails open: a list it cannot read is empty inputs, said in the log', () =>
      Effect.gen(function* () {
        const result = yield* gate(withWorkflow(), { quarantine: { lines: trusted.lines } })

        expectOutcome(result.outcome, 'Merged')
        expect(result.calls).toContain(
          `dispatch acme/web verify.yml gate/pr-5 ${JSON.stringify({
            runner: 'box',
            quarantine: '',
            'quarantine-run': '',
            'quarantine-commit': ''
          })}`
        )
        expect(result.lines).toContain(
          'quarantine: no list (the runs of verify.yml could not be listed): every test runs'
        )
        expect(result.facts.quarantine).toMatchObject({ applied: false, tests: 0 })
      })
    )

    it.live('logs a newer list that fails the strict decode, then takes an older one', () =>
      Effect.gen(function* () {
        const result = yield* gate(withWorkflow(), {
          quarantine: {
            ...trusted,
            runs: [
              ...trusted.runs,
              {
                id: 901,
                event: 'push',
                branch: 'main',
                createdAt: '2026-12-09T10:00:00Z',
                tree: 't1'
              }
            ],
            lists: new Map([...trusted.lists, [901, JSON.stringify({ ...listed, version: 2 })]])
          }
        })

        const skipped = result.lines.filter(line => line.startsWith('quarantine: run 901'))

        expect(skipped).toEqual([
          [
            "quarantine: run 901's list skipped (not a quarantine list: Expected 1 at",
            '["version"]): an older one is looked for'
          ].join(' ')
        ])
        expect(result.facts.quarantine).toEqual({ applied: true, tests: 1, run: 900, commit: 'c1' })
      })
    )

    it.live('computes nothing, says nothing, for a repository that did not opt in', () =>
      Effect.gen(function* () {
        const result = yield* gate(withWorkflow({}), { quarantine: trusted })

        expectOutcome(result.outcome, 'Merged')
        expect(result.calls).toContain('dispatch acme/web verify.yml gate/pr-5 {"runner":"box"}')
        expect(result.lines.filter(line => line.startsWith('quarantine:'))).toEqual([])
        expect(result.facts.quarantine).toBeUndefined()
      })
    )

    it.live('passes nothing to a workflow that takes no list, the list never computed', () =>
      Effect.gen(function* () {
        const result = yield* gate(makeScenario(undefined, optedIn), { quarantine: trusted })

        expect(result.calls).toContain('dispatch acme/web verify.yml gate/pr-5 {"runner":"box"}')
        expect(result.lines).toContain(
          [
            'quarantine: .github/workflows/verify.yml at the merge takes no quarantine inputs:',
            'none passed'
          ].join(' ')
        )
        expect(result.facts.quarantine).toBeUndefined()
      })
    )
  })

  it.live('runs a dry gate up to "would dispatch": nothing pushed, dispatched, set or merged', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const result = yield* gate({ ...scenario, request: { ...scenario.request, dry: true } })
      const { merge, base } = result.facts

      assert(merge !== undefined && base !== undefined, 'the dry gate built its merge')

      expect(result.outcome).toEqual(
        dryPassed.make({
          base,
          merge,
          tree: Sha.make(git(join(scenario.root, 'mirror.git'), 'rev-parse', `${merge}^{tree}`)),
          review: scenario.request.review,
          title: 'Pull request 5 (#5)',
          summary: 'It does a thing.'
        })
      )
      expect(operations(result.calls)).not.toContain('dispatch')
      expect(operations(result.calls)).not.toContain('createStatus')
      expect(operations(result.calls)).not.toContain('merge')
      expect(scenario.hasGateBranch()).toBe(false)
    })
  )

  it.live('deletes its gate branch while it holds its merge, a push it never recorded too', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const dry = yield* gate({ ...scenario, request: { ...scenario.request, dry: true } })
      const { merge, base } = dry.facts

      assert(merge !== undefined && base !== undefined, 'the dry gate built a merge')

      // A gate stopped right after its push (before it recorded anything more), resumed with a
      // head that moved: it ends refused, and its branch (its merge) goes.
      git(
        join(scenario.root, 'mirror.git'),
        'push',
        '--quiet',
        scenario.origin,
        `${merge}:refs/heads/gate/pr-5`
      )

      const moved = { ...scenario, request: { ...scenario.request, head: sha('9') } }
      const refusedLate = yield* gate(moved, {}, { base, merge })

      expectOutcome(refusedLate.outcome, 'Refused', { reason: 'HEAD_MOVED' })
      expect(scenario.hasGateBranch()).toBe(false)

      // tm.sh pushed its own gate since: the same facts leave it alone.
      git(scenario.origin, 'update-ref', 'refs/heads/gate/pr-5', scenario.head)

      yield* gate(moved, {}, { base, merge })
      expect(scenario.gateCommit()).toBe(scenario.head)
    })
  )

  it.live("leaves a gate branch it did not push alone (tm.sh's, gating the same PR)", () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      // tm.sh's gate branch for #5: the head, standing in for its merge.
      git(scenario.origin, 'update-ref', 'refs/heads/gate/pr-5', scenario.head)

      const dry = yield* gate({ ...scenario, request: { ...scenario.request, dry: true } })

      expectOutcome(dry.outcome, 'DryPassed')
      expect(scenario.hasGateBranch()).toBe(true)

      // A real gate refused before it pushed leaves it alone too.
      const refusedEarly = yield* gate({
        ...scenario,
        request: { ...scenario.request, head: sha('9') }
      })

      expectOutcome(refusedEarly.outcome, 'Refused', { reason: 'HEAD_MOVED' })
      expect(scenario.hasGateBranch()).toBe(true)
    })
  )

  it.live('fails on a red gate run, naming the jobs, and gives the head failed checks', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      const result = yield* gate(scenario, {
        gate: s =>
          Option.some({
            run: gateRunFixture(s, 0, { status: 'completed', conclusion: 'failure' }),
            jobs: gateJobs('success', ['e2e'])
          }),
        checksConclusion: 'failure'
      })

      expect(result.outcome).toEqual(
        failed.make({
          stage: 'gate',
          detail: `gate run 101 failure: e2e did not succeed: ${nextAfter('gate')}`
        })
      )
      expect(result.calls.filter(call => call.startsWith('dispatch'))).toHaveLength(2)
      expect(operations(result.calls)).not.toContain('merge')
    })
  )

  it.live('refuses a head that moved since the review, before any work', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const result = yield* gate({ ...scenario, request: { ...scenario.request, head: sha('9') } })

      expectOutcome(result.outcome, 'Refused', { reason: 'HEAD_MOVED' })
      expect(operations(result.calls)).toEqual(['pullRequest'])
    })
  )

  it.live('refuses when main moved while the gate ran (TIP MOVED), or the head did', () =>
    Effect.gen(function* () {
      const tip = makeScenario()

      // Main moves while the gate run runs: no checks for the head, no status, no merge.
      const moved = yield* gate(tip, {
        onGate: world => ({
          ...world,
          branches: new Map(world.branches).set(branchKey(repo, 'main'), sha('7'))
        })
      })

      expectOutcome(moved.outcome, 'Refused', { reason: 'TIP_MOVED' })
      expect(moved.calls.filter(call => call.includes('gate-status.yml'))).toEqual([])
      expect(operations(moved.calls)).not.toContain('createStatus')

      const head = makeScenario()

      const pushed = yield* gate(head, {
        onChecks: world => {
          const pull = world.pulls.get(pullKey(repo, 5))

          return pull === undefined
            ? world
            : {
                ...world,
                pulls: new Map(world.pulls).set(pullKey(repo, 5), {
                  ...pull,
                  head: { ...pull.head, sha: sha('8') }
                })
              }
        }
      })

      expectOutcome(pushed.outcome, 'Refused', { reason: 'HEAD_MOVED' })
      // Refused before the review status: a status on a head no review covered is never set.
      expect(operations(pushed.calls)).not.toContain('createStatus')
      expect(head.hasGateBranch()).toBe(false)
    })
  )

  it.live('refuses a merge that conflicts, naming the file', () =>
    Effect.gen(function* () {
      const scenario = makeScenario({ file: 'b.txt', text: 'b from #5\n' })
      const result = yield* gate(scenario)

      expect(result.outcome).toEqual(
        refused.make({
          reason: 'MERGE_CONFLICT',
          detail:
            'the merge conflicts in b.txt: merge the base into the PR, push, review, queue again'
        })
      )
      expect(operations(result.calls)).not.toContain('dispatch')
    })
  )

  it.live("refuses a change to the CI's definition unless the review covered it", () =>
    Effect.gen(function* () {
      const change = { file: '.github/workflows/verify.yml', text: 'name: verify\n' }
      const refused = yield* gate(makeScenario(change))

      expectOutcome(refused.outcome, 'Refused', { reason: 'CI_DEFINITION_CHANGED' })

      const covered = makeScenario(change)

      const merged = yield* gate({
        ...covered,
        request: { ...covered.request, ciChangesReviewed: true }
      })

      expectOutcome(merged.outcome, 'Merged')
      expect(merged.lines).toContain('CI DEFINITION CHANGED: .github/workflows/verify.yml')
    })
  )

  it.live('refuses to resume an exclusive gate under shared policy', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const world = { ...scenario.world, variables: new Map() }
      const result = yield* gate({ ...scenario, world }, {}, { mode: 'exclusive' })

      expectOutcome(result.outcome, 'Refused', { reason: 'CONFIG_INVALID' })
      expect(operations(result.calls)).not.toContain('dispatch')
    })
  )

  it.live('refuses shared drafts without changing readiness or dispatching', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const key = pullKey(repo, 5)
      const pull = scenario.world.pulls.get(key)

      if (pull === undefined) return yield* Effect.die('missing pull')

      const pulls = new Map([[key, { ...pull, draft: true }]])
      const world = { ...scenario.world, variables: new Map(), pulls }
      const result = yield* gate({ ...scenario, world })

      expectOutcome(result.outcome, 'Refused', { reason: 'NOT_OPEN' })
      expect(operations(result.calls)).not.toContain('markReady')
      expect(operations(result.calls)).not.toContain('dispatch')
    })
  )

  it.live('uses hosted verification without writing head statuses on shared repositories', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const off = { ...scenario, world: { ...scenario.world, variables: new Map() } }
      const result = yield* gate(off)

      expectOutcome(result.outcome, 'Merged')
      expect(result.calls.filter(call => call.startsWith('dispatch '))).toEqual([
        'dispatch acme/web verify.yml gate/pr-5 {"runner":"github-hosted"}'
      ])
      expect(operations(result.calls)).not.toContain('createStatus')
    })
  )

  it.live('cancels a run the machine never admits (light jobs do not count), and fails', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      const result = yield* gate(scenario, {
        gate: s =>
          Option.some({
            run: gateRunFixture(s, 0, { status: 'queued' }),
            jobs: [
              jobFixture(1, 'quarantine-plan', 'success', { labels: ['self-hosted', 'box-light'] }),
              jobFixture(2, 'static', null, { status: 'queued', started_at: null })
            ]
          })
      })

      expectOutcome(result.outcome, 'Failed', {
        stage: 'gate',
        detail: [
          "run 101 not admitted 5s after its dispatch (the machine's queue):",
          nextAfter('gate')
        ].join(' ')
      })
      expect(result.calls).toContain('forceCancelRun acme/web 101')
      expect(result.facts.admittedAt).toBeUndefined()
      // Its jobs ask for the minter's labels: the minter's (the stall rule's, not the listener's).
      expect(result.facts.gatePool).toBe('minter')
    })
  )

  it.live("fails on a run that is not the gate's own (another event's run of the merge)", () =>
    Effect.gen(function* () {
      const result = yield* gate(makeScenario(), {
        gate: s =>
          Option.some({
            run: gateRunFixture(s, 0, {
              event: 'push',
              status: 'completed',
              conclusion: 'success'
            }),
            jobs: gateJobs('success')
          })
      })

      expectOutcome(result.outcome, 'Failed', { stage: 'gate' })
      expect(operations(result.calls)).not.toContain('merge')
    })
  )

  it.live('finds its run when GitHub does not name it, by the gate branch and the merge', () =>
    Effect.gen(function* () {
      const result = yield* gate(makeScenario(), { named: false })

      expectOutcome(result.outcome, 'Merged', { gateRun: 101 })
      expect(operations(result.calls)).toContain('listRuns')
    })
  )

  it.live('resumes: waits for the run it recorded, never dispatching a second', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      // A first gate, interrupted once its run is dispatched (the run going on without it).
      const first = yield* runScenario(scenario, {
        gate: s =>
          Option.some({
            run: gateRunFixture(s, 0, { status: 'in_progress' }),
            jobs: gateJobs(null)
          })
      })

      const fiber = yield* Effect.forkChild(
        runGate(scenario.request).pipe(Effect.provide(first.services))
      )

      yield* Effect.gen(function* () {
        for (;;) {
          if ((yield* first.journal.facts).gateRun !== undefined) return

          yield* Effect.yieldNow
        }
      })
      yield* Fiber.interrupt(fiber)

      const recorded = yield* first.journal.facts

      // Interrupted, it left its branch and its run.
      expect(scenario.hasGateBranch()).toBe(true)
      expect((yield* first.fake.ledger).map(call => call.operation)).not.toContain('forceCancelRun')

      // The run ends; a second gate resumes from what the first recorded.
      const resumed = yield* runScenario(
        {
          ...scenario,
          world: {
            ...(yield* first.fake.world),
            runs: new Map([
              [101, gateRunFixture(scenario, 101, { status: 'completed', conclusion: 'success' })]
            ]),
            jobs: new Map([[101, gateJobs('success')]])
          }
        },
        {},
        recorded
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(resumed.services))
      const calls = (yield* resumed.fake.ledger).map(call => `${call.operation} ${call.args}`)

      expectOutcome(outcome, 'Merged', { gateRun: 101 })
      expect(calls.filter(call => call.includes('verify.yml'))).toEqual([])
      expect(yield* resumed.journal.lines).toContain('gate run 101: waited for again (resumed)')
    })
  )

  it.live('fails when GitHub refuses the review status, and merges nothing', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const { fake, services } = yield* runScenario(scenario)

      yield* fake.failNext(
        'createStatus',
        new GitHubRequestFailed({
          method: 'POST',
          path: 'statuses',
          status: 422,
          message: 'description is too long'
        })
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))

      expectOutcome(outcome, 'Failed', { stage: 'landing' })
      expect(
        operations((yield* fake.ledger).map(call => `${call.operation} ${call.args}`))
      ).not.toContain('merge')
    })
  )

  it.live('tries a merge GitHub is not ready for again, and a moved head is refused', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const { fake, services } = yield* runScenario(scenario)

      const notYet = new GitHubRequestFailed({
        method: 'PUT',
        path: 'merge',
        status: 405,
        message: 'Required status check is expected'
      })

      yield* fake.failNext('merge', notYet)
      yield* fake.failNext('merge', notYet)

      expectOutcome(yield* runGate(scenario.request).pipe(Effect.provide(services)), 'Merged')

      const moved = makeScenario()
      const second = yield* runScenario(moved)

      yield* second.fake.failNext(
        'merge',
        new GitHubRequestFailed({
          method: 'PUT',
          path: 'merge',
          status: 409,
          message: 'Head branch was modified'
        })
      )

      expectOutcome(
        yield* runGate(moved.request).pipe(Effect.provide(second.services)),
        'Refused',
        {
          reason: 'HEAD_MOVED'
        }
      )

      // The review status it set on the head is withdrawn: failure, saying why.
      const reviews = (yield* second.fake.world).statuses.filter(each => each.context === 'review')

      expect(reviews.map(each => each.state)).toEqual(['success', 'failure'])
      expect(reviews[1]?.description).toMatch(/^merge-queue refused: HEAD_MOVED: #5's head moved/u)
      expect(reviews[1]?.sha).toBe(moved.request.head)
    })
  )

  it.live('marks a draft ready before its status and merge', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const pull = scenario.world.pulls.get(pullKey(repo, 5))

      if (pull === undefined) return yield* Effect.die('no pull request in the scenario')

      const draft = {
        ...scenario,
        world: { ...scenario.world, pulls: new Map([[pullKey(repo, 5), { ...pull, draft: true }]]) }
      }

      const result = yield* gate(draft)

      expectOutcome(result.outcome, 'Merged')
      expect(
        operations(result.calls).filter(op =>
          ['markReady', 'createStatus', 'merge'].includes(op ?? '')
        )
      ).toEqual(['markReady', 'createStatus', 'merge'])
    })
  )

  it.live(
    "verifies a squash main's fetch shows only a while after the merge; unverified past it",
    () =>
      Effect.gen(function* () {
        const soon = yield* gate(makeScenario(), { mainLag: Duration.millis(50) })

        expectOutcome(soon.outcome, 'Merged')
        expect(
          GateOutcome.guards.Merged(soon.outcome) &&
            Verification.guards.Verified(soon.outcome.verification)
        ).toBe(true)

        // Past the six fetches (100 ms here), the check gives up: merged, unverified.
        const late = yield* gate(makeScenario(), { mainLag: Duration.seconds(2) })

        expect(
          GateOutcome.guards.Merged(late.outcome) &&
            Verification.guards.Unverified(late.outcome.verification)
        ).toBe(true)
      })
  )

  it.live('reports a merge whose tree is not the gated one as merged, with the mismatch', () =>
    Effect.gen(function* () {
      const result = yield* gate(makeScenario(), { squashTree: 'other' })

      expectOutcome(result.outcome, 'Merged')
      expect(
        GateOutcome.guards.Merged(result.outcome) &&
          Verification.guards.TreeMismatch(result.outcome.verification)
      ).toBe(true)
      expect(result.lines.some(line => line.startsWith('TREE MISMATCH'))).toBe(true)
    })
  )

  it.live('reports the gated tree landed on another base as merged, on another base', () =>
    Effect.gen(function* () {
      // A push to main that changed no file landed between the tip check and the merge: the
      // squash has the gated tree, on a parent the gate did not test on.
      const scenario = makeScenario()
      const result = yield* gate(scenario, { squashBase: 'other' })

      expectOutcome(result.outcome, 'Merged')

      const verification = GateOutcome.guards.Merged(result.outcome)
        ? result.outcome.verification
        : undefined

      assert(
        verification !== undefined && Verification.guards.BaseMismatch(verification),
        'landed on another base'
      )
      expect(verification.gated).toBe(scenario.base)
      expect(verification.landed).not.toBeNull()
      expect(verification.landed).not.toBe(scenario.base)
      expect(result.lines.some(line => line.startsWith('LANDED ON ANOTHER BASE'))).toBe(true)
    })
  )

  it.live(
    'finds a run dispatched before a stop (intent recorded, run not), never dispatching again',
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()
        // A dry gate builds the merge in merge-queue's mirror; the stopped gate recorded it and its
        // intent.
        const dry = yield* gate({ ...scenario, request: { ...scenario.request, dry: true } })
        const { merge, base } = dry.facts

        assert(merge !== undefined && base !== undefined, 'the dry gate built a merge')

        git(
          join(scenario.root, 'mirror.git'),
          'push',
          '--quiet',
          scenario.origin,
          `${merge}:refs/heads/gate/pr-5`
        )

        const run = gateRunFixture(scenario, 150, { status: 'completed', conclusion: 'success' })

        const resumed = yield* gate(
          {
            ...scenario,
            world: {
              ...scenario.world,
              runs: new Map([[150, run]]),
              jobs: new Map([[150, gateJobs('success')]])
            }
          },
          {},
          { base, merge, dispatchedAt: Date.now() - 60_000 }
        )

        expectOutcome(resumed.outcome, 'Merged', { gateRun: 150 })
        expect(resumed.calls.filter(call => call.includes('verify.yml gate/pr-5 {'))).toEqual([])
        expect(resumed.lines).toContain('gate run 150: found by its branch and merge (resumed)')
      })
  )

  it.live('finds the run a dispatch started when its answer was lost, and dispatches once', () =>
    Effect.gen(function* () {
      const result = yield* gate(makeScenario(), { dispatchLost: true })

      expectOutcome(result.outcome, 'Merged', { gateRun: 101 })
      expect(
        result.calls.filter(call => call.startsWith('dispatch acme/web verify.yml'))
      ).toHaveLength(1)
    })
  )

  it.live(
    'waits out GitHub failures that pass (rate limit, no answer, 5xx); fails on a 404 for good',
    () =>
      Effect.gen(function* () {
        const scenario = makeScenario()

        const passing = yield* runScenario(scenario, {
          gate: s =>
            Option.some({
              run: gateRunFixture(s, 0, { status: 'completed', conclusion: 'success' }),
              jobs: gateJobs('success')
            })
        })

        yield* passing.fake.failNext(
          'run',
          new GitHubRateLimited({ until: Date.now() + 50, message: 'limit' })
        )
        yield* passing.fake.failNext(
          'run',
          new GitHubUnreachable({ method: 'GET', path: 'runs', message: 'down' })
        )
        yield* passing.fake.failNext(
          'runJobs',
          new GitHubRequestFailed({
            method: 'GET',
            path: 'jobs',
            status: 502,
            message: 'Bad Gateway'
          })
        )

        expectOutcome(
          yield* runGate(scenario.request).pipe(Effect.provide(passing.services)),
          'Merged'
        )

        const notFound = (path: string) =>
          new GitHubRequestFailed({ method: 'GET', path, status: 404, message: 'Not Found' })

        // Right after the dispatch, GitHub's run endpoints may not know the run yet (#848): read
        // again, within the grace.
        const young = makeScenario()
        const catchingUp = yield* runScenario(young)

        yield* catchingUp.fake.failNext('runJobs', notFound('jobs'))
        yield* catchingUp.fake.failNext('run', notFound('runs'))

        expectOutcome(
          yield* runGate(young.request).pipe(Effect.provide(catchingUp.services)),
          'Merged'
        )

        // Past the grace (none here), a 404 is the run gone.
        const gone = makeScenario()

        const failing = yield* runScenario(
          gone,
          {},
          {},
          { ...fastTimings, notFoundGrace: Duration.zero }
        )

        // The cleanup's read 404s too: the run is cancelled all the same.
        yield* failing.fake.failNext('run', notFound('runs'))
        yield* failing.fake.failNext('run', notFound('runs'))

        expectOutcome(
          yield* runGate(gone.request).pipe(Effect.provide(failing.services)),
          'Failed',
          { stage: 'gate' }
        )
        expect((yield* failing.fake.ledger).map(call => call.operation)).toContain('forceCancelRun')
        expect(yield* failing.journal.lines).toContain('gate run 101 force-cancelled')
      })
  )

  it.live('reads again a gate-status run GitHub does not serve yet (#847), within the grace', () =>
    Effect.gen(function* () {
      const lagging = makeScenario()
      const late = yield* runScenario(lagging, { checksLag: Duration.millis(100) })

      expectOutcome(yield* runGate(lagging.request).pipe(Effect.provide(late.services)), 'Merged')
      expect((yield* late.journal.lines).some(line => line.includes('not readable yet'))).toBe(true)

      // Without the grace, the 404 fails the gate at its checks, as #847's did.
      const strict = makeScenario()

      const without = yield* runScenario(
        strict,
        { checksLag: Duration.millis(100) },
        {},
        { ...fastTimings, notFoundGrace: Duration.zero }
      )

      expectOutcome(
        yield* runGate(strict.request).pipe(Effect.provide(without.services)),
        'Failed',
        {
          stage: 'checks'
        }
      )
    })
  )

  it.live('fails a run pending with no job as stuck, well before the queue cap', () =>
    Effect.gen(function* () {
      const result = yield* gate(makeScenario(), {
        gate: s => Option.some({ run: gateRunFixture(s, 0, { status: 'pending' }), jobs: [] })
      })

      expectOutcome(result.outcome, 'Failed', { stage: 'gate' })
      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.detail).toMatch(
        /stuck concurrency group/u
      )
      // The run never ended: the head's checks are not made to say it failed.
      expect(result.calls.filter(call => call.includes('gate-status.yml'))).toEqual([])
    })
  )

  it.live('resumes after the merge: no second merge, the tree still checked', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const first = yield* gate(scenario)

      assert(GateOutcome.guards.Merged(first.outcome), 'the first gate merged')

      // The fact was written: the resumed gate goes straight to the check.
      const recorded = yield* gate({ ...scenario, world: first.world }, {}, first.facts)

      expectOutcome(recorded.outcome, 'Merged', { sha: first.outcome.sha })
      expect(operations(recorded.calls)).not.toContain('merge')
      expect(operations(recorded.calls)).not.toContain('dispatch')

      // The merge happened but its fact did not: GitHub says it merged, with its commit.
      const pull = first.world.pulls.get(pullKey(repo, 5))

      assert(pull !== undefined, 'the pull request is there')

      const world = {
        ...first.world,
        pulls: new Map([[pullKey(repo, 5), { ...pull, merge_commit_sha: first.outcome.sha }]])
      }

      const { merged: _merged, ...unrecorded } = first.facts
      const seen = yield* gate({ ...scenario, world }, {}, unrecorded)

      expectOutcome(seen.outcome, 'Merged', { sha: first.outcome.sha })
      expect(operations(seen.calls)).not.toContain('merge')
    })
  )

  it.live('a merge whose answer was lost but which merged is Merged, the PUT not sent again', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const run = yield* runScenario(scenario)

      yield* run.fake.loseNextMerge(
        new GitHubUnreachable({ method: 'PUT', path: 'merge', message: 'no answer' })
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(run.services))
      const calls = (yield* run.fake.ledger).map(call => call.operation)

      expectOutcome(outcome, 'Merged', {
        verification: Verification.cases.Verified.make({})
      })
      expect(calls.filter(operation => operation === 'merge')).toHaveLength(1)
      expect((yield* run.journal.facts).merged).toBe(
        GateOutcome.guards.Merged(outcome) ? outcome.sha : ''
      )
    })
  )

  it.live('a merge with no answer that did not merge fails, never sent again blindly', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const run = yield* runScenario(scenario)

      yield* run.fake.failNext(
        'merge',
        new GitHubRequestFailed({
          method: 'PUT',
          path: 'merge',
          status: 502,
          message: 'Bad Gateway'
        })
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(run.services))
      const calls = (yield* run.fake.ledger).map(call => call.operation)

      expectOutcome(outcome, 'Failed', { stage: 'landing' })
      expect(calls.filter(operation => operation === 'merge')).toHaveLength(1)
    })
  )

  it.live('sends a merge the rate limit refused again, and waits out the landing reads', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const run = yield* runScenario(scenario)
      const limited = new GitHubRateLimited({ until: Date.now() + 50, message: 'limit' })
      const down = new GitHubUnreachable({ method: 'GET', path: 'pulls', message: 'down' })

      yield* run.fake.failNext('merge', limited)
      yield* run.fake.failNext('createStatus', down)
      yield* run.fake.failNext('branchTip', down)

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(run.services))
      const calls = (yield* run.fake.ledger).map(call => call.operation)

      expectOutcome(outcome, 'Merged')
      expect(calls.filter(operation => operation === 'merge')).toHaveLength(2)
    })
  )

  it.live('cancels a run known only by its intent when a resumed gate is refused early', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const merge = sha('8')

      const running = runFixture(repo, 150, 'verify.yml', {
        head_sha: merge,
        head_branch: 'gate/pr-5',
        status: 'in_progress'
      })

      const result = yield* gate(
        {
          ...scenario,
          request: { ...scenario.request, head: sha('9') },
          world: { ...scenario.world, runs: new Map([[150, running]]) }
        },
        {},
        { merge, dispatchedAt: Date.now() - 60_000, gateWorkflow: 'verify.yml' }
      )

      expectOutcome(result.outcome, 'Refused', { reason: 'HEAD_MOVED' })
      expect(operations(result.calls)).toContain('forceCancelRun')
    })
  )

  it.live('does not look for the run of a dispatch GitHub refused', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const run = yield* runScenario(scenario)

      yield* run.fake.failNext(
        'dispatch',
        new GitHubRequestFailed({
          method: 'POST',
          path: 'dispatches',
          status: 422,
          message: 'No ref'
        })
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(run.services))
      const calls = (yield* run.fake.ledger).map(call => call.operation)

      expectOutcome(outcome, 'Failed', { stage: 'gate' })
      expect(calls).not.toContain('listRuns')
      expect((yield* run.journal.facts).dispatchRefused).toBe(true)
    })
  )

  it.live('withdraws its review status when it dies after setting it', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()
      const { fake, services } = yield* runScenario(scenario, { mergeDies: true })
      const exit = yield* runGate(scenario.request).pipe(Effect.provide(services), Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)

      const reviews = (yield* fake.world).statuses.filter(each => each.context === 'review')

      expect(reviews.map(each => each.state)).toEqual(['success', 'failure'])
      expect(reviews[1]?.description).toMatch(
        /^merge-queue failed at landing: merge-queue failed: .*merge crashed/u
      )
    })
  )
})
