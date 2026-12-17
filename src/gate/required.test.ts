import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { GitHubRequestFailed } from '../github/errors.ts'
import { branchKey } from '../github/testing/fake-github.ts'
import type { FakeWorld } from '../github/testing/fake-github.ts'
import type { CheckRun, RequiredCheck } from '../github/types.ts'
import { defaultRepoConfig } from './config.ts'
import { runGate } from './gate.ts'
import { GateOutcome } from './model.ts'
import { describeRequired, extraRequired, stateOf } from './required.ts'
import { makeScenario, repo, runScenario } from './testing/scenario.ts'
import type { Scenario } from './testing/scenario.ts'

const actions = 15368

/** What the gate says of a plan without rulesets, after GitHub's status and message. */
const noRulesetsSaid = 'this plan has no rulesets, so no extra required checks'

/** catalog's rules on main (ruleset 28703349): the gate's three, review, districts-release. */
const catalogRules: ReadonlyArray<RequiredCheck> = [
  { context: 'static', integrationId: actions },
  { context: 'test', integrationId: actions },
  { context: 'e2e', integrationId: actions },
  { context: 'review', integrationId: null },
  { context: 'districts-release', integrationId: actions }
]

const run = (id: number, status: string, conclusion: string | null, app = actions): CheckRun => ({
  id,
  name: 'districts-release',
  status,
  conclusion,
  html_url: `https://github.com/acme/catalog/actions/runs/1/job/${id}`,
  app: { id: app }
})

describe('the required checks the gate does not provide', () => {
  it('are the rules’ contexts less its required jobs and its review status', () => {
    expect(extraRequired(defaultRepoConfig, catalogRules)).toEqual([
      { context: 'districts-release', integrationId: actions }
    ])
    // web's and notes's rules today (2026-12-11): the gate's own alone.
    expect(extraRequired(defaultRepoConfig, catalogRules.slice(0, 4))).toEqual([])
  })

  it('reads a check run (its app’s, the latest), else a status; neither is missing', () => {
    const check = catalogRules[4] ?? { context: '', integrationId: null }

    expect(stateOf(check, [run(1, 'in_progress', null)], []).state).toBe('pending')
    expect(stateOf(check, [run(1, 'completed', 'success')], []).state).toBe('success')
    expect(stateOf(check, [run(1, 'completed', 'skipped')], []).state).toBe('success')
    expect(stateOf(check, [run(1, 'completed', 'failure')], [])).toMatchObject({
      state: 'failure',
      detail: 'failure (https://github.com/acme/catalog/actions/runs/1/job/1)'
    })
    // The latest run counts: a re-run that passed after a failure.
    expect(
      stateOf(check, [run(1, 'completed', 'failure'), run(2, 'completed', 'success')], []).state
    ).toBe('success')
    // Another app's run of that name is not the one the rule requires.
    expect(stateOf(check, [run(1, 'completed', 'success', 99)], []).state).toBe('missing')
    // Nor a status of that context, from whatever source: the rule names an app.
    expect(
      stateOf(check, [], [{ context: 'districts-release', state: 'success', description: null }])
        .state
    ).toBe('missing')

    const any = { context: 'districts-release', integrationId: null }

    expect(
      stateOf(any, [], [{ context: 'districts-release', state: 'error', description: 'no' }])
    ).toMatchObject({ state: 'failure', detail: 'error: no' })
    expect(
      stateOf(any, [], [{ context: 'districts-release', state: 'pending', description: null }])
        .state
    ).toBe('pending')
  })
})

/** The scenario's world with catalog's rules and the head's districts-release run. */
const withRules = (scenario: Scenario, runs: ReadonlyArray<CheckRun>): FakeWorld => ({
  ...scenario.world,
  requiredChecks: new Map([[branchKey(repo, 'main'), catalogRules]]),
  checkRuns: runs.map(each => ({ repo, sha: scenario.head, ...each }))
})

/**
 * The gate with the head's districts-release run as `initial`, set to `later` once the gate waits
 * for it (its `required` stage: an injection while it waits); its outcome, calls, log, stages and
 * facts.
 */
const gateWith = (initial: ReadonlyArray<CheckRun>, later?: ReadonlyArray<CheckRun>) =>
  Effect.gen(function* () {
    const scenario = makeScenario()

    const { fake, journal, services } = yield* runScenario({
      ...scenario,
      world: withRules(scenario, initial)
    })

    const flip =
      later === undefined
        ? undefined
        : yield* journal.stages.pipe(
            Effect.repeat({ until: stages => stages.includes('required') }),
            Effect.andThen(
              fake.update(current => ({
                ...current,
                checkRuns: later.map(each => ({ repo, sha: scenario.head, ...each }))
              }))
            ),
            Effect.forkChild
          )

    const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))

    if (flip !== undefined) yield* Fiber.interrupt(flip)

    return {
      outcome,
      operations: (yield* fake.ledger).map(call => call.operation),
      lines: yield* journal.lines,
      stages: yield* journal.stages,
      facts: yield* journal.facts
    }
  })

describe('the gate with a required check of its own (catalog’s districts-release)', () => {
  it.live('refuses before dispatching when it is red on the head', () =>
    Effect.gen(function* () {
      const result = yield* gateWith([run(1, 'completed', 'failure')])

      expect(GateOutcome.guards.Refused(result.outcome)).toBe(true)
      expect(result.outcome).toMatchObject({ reason: 'REQUIRED_CHECK_FAILED' })
      expect(String(GateOutcome.guards.Refused(result.outcome) && result.outcome.detail)).toContain(
        'districts-release failure'
      )
      // No gate run spent, nothing merged.
      expect(result.operations).not.toContain('dispatch')
      expect(result.operations).not.toContain('merge')
    })
  )

  it.live('waits for it pending, then merges once it passes (pending → success)', () =>
    Effect.gen(function* () {
      const result = yield* gateWith(
        [run(1, 'in_progress', null)],
        [run(1, 'completed', 'success')]
      )

      expect(GateOutcome.guards.Merged(result.outcome)).toBe(true)
      // Its own stage, between the checks and the landing, and its states said as they changed.
      expect(result.stages).toEqual(expect.arrayContaining(['checks', 'required', 'landing']))
      expect(result.stages.indexOf('required')).toBeGreaterThan(result.stages.indexOf('checks'))
      expect(result.stages.indexOf('required')).toBeLessThan(result.stages.indexOf('landing'))
      expect(
        result.lines.some(line => line.includes('also require: districts-release pending'))
      ).toBe(true)
      expect(result.lines).toContain('required checks: districts-release success')
      expect(result.facts.requiredChecks?.map(each => each.state)).toEqual(['success'])
      // The merge came after it passed, at the first try.
      expect(result.operations.filter(operation => operation === 'merge')).toEqual(['merge'])
    })
  )

  it.live('fails at the wait, naming it, when it goes red (pending → failure)', () =>
    Effect.gen(function* () {
      const result = yield* gateWith([run(1, 'queued', null)], [run(1, 'completed', 'failure')])

      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.stage).toBe('required')
      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.detail).toContain(
        'required check districts-release failure'
      )
      expect(result.operations).not.toContain('merge')
    })
  )

  it.live('fails at its deadline when it never passes, naming it', () =>
    Effect.gen(function* () {
      const result = yield* gateWith([run(1, 'in_progress', null)])

      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.stage).toBe('required')
      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.detail).toContain(
        'required check districts-release pending'
      )
      expect(result.operations).not.toContain('merge')
    })
  )

  it.live('asks nothing more of a repository whose rules require only the gate’s own', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      const { fake, journal, services } = yield* runScenario({
        ...scenario,
        world: {
          ...scenario.world,
          requiredChecks: new Map([[branchKey(repo, 'main'), catalogRules.slice(0, 4)]])
        }
      })

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))
      const operations = (yield* fake.ledger).map(call => call.operation)

      expect(GateOutcome.guards.Merged(outcome)).toBe(true)
      expect(operations.filter(each => each === 'requiredChecks')).toEqual(['requiredChecks'])
      expect(operations).not.toContain('checkRuns')
      expect(yield* journal.stages).not.toContain('required')
      expect(describeRequired([])).toBe('')
    })
  )

  it.live('fails soon, with why, when it never reports (missing past missingCap)', () =>
    Effect.gen(function* () {
      const result = yield* gateWith([])

      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.stage).toBe('required')
      expect(GateOutcome.guards.Failed(result.outcome) && result.outcome.detail).toContain(
        'districts-release never reported on the head (a workflow skipped by a paths: filter'
      )
      // Said at prepare already, with the same hint.
      expect(
        result.lines.some(
          line =>
            line.includes('districts-release not reported on the head yet') &&
            line.includes('paths: filter')
        )
      ).toBe(true)
      expect(result.operations).not.toContain('merge')
    })
  )

  it.live('waits for one not reported yet that then reports and passes (missing → success)', () =>
    Effect.gen(function* () {
      const result = yield* gateWith([], [run(1, 'completed', 'success')])

      expect(GateOutcome.guards.Merged(result.outcome)).toBe(true)
      expect(result.lines).toContain('required checks: districts-release success')
    })
  )

  it.live('resumes in `required` after a restart, and merges once it passes', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      const first = yield* runScenario({
        ...scenario,
        world: withRules(scenario, [run(1, 'in_progress', null)])
      })

      // The first gate waits in `required`; the service stops (the gate interrupted there).
      const gating = yield* runGate(scenario.request).pipe(
        Effect.provide(first.services),
        Effect.forkChild
      )

      yield* first.journal.stages.pipe(
        Effect.repeat({ until: stages => stages.includes('required') })
      )
      yield* Fiber.interrupt(gating)

      const facts = yield* first.journal.facts

      expect(facts.checksPassed).toBe(true)
      expect(facts.requiredChecks?.map(each => each.state)).toEqual(['pending'])

      // Resumed on the same GitHub, from its facts: no second gate run, no second gate-status.
      const second = yield* runScenario({ ...scenario, world: yield* first.fake.world }, {}, facts)

      const flip = yield* second.journal.stages.pipe(
        Effect.repeat({ until: stages => stages.includes('required') }),
        Effect.andThen(
          second.fake.update(current => ({
            ...current,
            checkRuns: [{ repo, sha: scenario.head, ...run(1, 'completed', 'success') }]
          }))
        ),
        Effect.forkChild
      )

      const outcome = yield* runGate(scenario.request).pipe(Effect.provide(second.services))

      yield* Fiber.join(flip)

      const operations = (yield* second.fake.ledger).map(call => call.operation)

      expect(GateOutcome.guards.Merged(outcome)).toBe(true)
      expect(operations).not.toContain('dispatch')
      expect(operations.filter(each => each === 'merge')).toEqual(['merge'])
    })
  )

  it.live(
    'takes a plan without rulesets (403 or 404) as no extra checks, said once, and merges',
    () =>
      Effect.gen(function* () {
        for (const [status, message] of [
          [403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.'],
          [404, 'Not Found']
        ] as const) {
          const scenario = makeScenario()
          const { fake, journal, services } = yield* runScenario(scenario)

          yield* fake.failNext(
            'requiredChecks',
            new GitHubRequestFailed({
              method: 'GET',
              path: `repos/${repo}/rules/branches/main?per_page=100`,
              status,
              message
            })
          )

          const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))
          const lines = yield* journal.lines
          const said = lines.filter(line => line.includes('this plan has no rulesets'))

          expect(GateOutcome.guards.Merged(outcome)).toBe(true)
          expect(said).toEqual([
            `main's rules cannot be read (${status}: ${message}): ${noRulesetsSaid}`
          ])
          expect((yield* journal.facts).requiredChecks).toBeUndefined()
          expect((yield* journal.stages).includes('required')).toBe(false)
        }
      })
  )

  it.live('still fails the gate on any other failure to read the rules: another 403, a 500', () =>
    Effect.gen(function* () {
      for (const [status, message] of [
        [403, 'Resource not accessible by integration'],
        [500, 'Server Error']
      ] as const) {
        const scenario = makeScenario()
        const { fake, services } = yield* runScenario(scenario)

        yield* fake.failNext(
          'requiredChecks',
          new GitHubRequestFailed({
            method: 'GET',
            path: `repos/${repo}/rules/branches/main?per_page=100`,
            status,
            message
          })
        )

        const outcome = yield* runGate(scenario.request).pipe(Effect.provide(services))

        expect(GateOutcome.guards.Failed(outcome) && outcome.stage).toBe('preparing')
        // GitHub's message quoted, so the owner sees why.
        expect(GateOutcome.guards.Failed(outcome) && outcome.detail).toContain(message)
        expect((yield* fake.ledger).map(call => call.operation)).not.toContain('dispatch')
      }
    })
  )
})
