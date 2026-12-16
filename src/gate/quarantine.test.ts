import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { RepoName } from '../github/types.ts'
import {
  candidateRuns,
  declaresQuarantine,
  describePlan,
  describeSkipped,
  dispatchInputsLimit,
  landedTrees,
  planQuarantine,
  QuarantineSource,
  quarantineInputs,
  trustedBranches
} from './quarantine.ts'
import type {
  SkippedList,
  LineCommit,
  QuarantineList,
  QuarantinePlan,
  WorkflowRunSummary
} from './quarantine.ts'
import { fakeQuarantineSource } from './testing/fake-quarantine.ts'
import type { FakeQuarantineWorld } from './testing/fake-quarantine.ts'

const oo = RepoName.make('acme/web')

const settings = {
  base: 'main',
  workflow: 'verify.yml',
  artifact: 'quarantine-list',
  branchesVariable: 'QUARANTINE_BRANCHES'
}

/** A line of commits `c<n>` with trees `t<n>`, newest first, each the next one's child. */
const line = (...numbers: ReadonlyArray<number>): ReadonlyArray<LineCommit> =>
  numbers.map((n, at) => ({
    sha: `c${n}`,
    tree: `t${n}`,
    parent: at + 1 < numbers.length ? `c${numbers[at + 1]}` : null
  }))

const run = (id: number, fields: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id,
  event: 'workflow_dispatch',
  branch: `gate/pr-${id}`,
  createdAt: `2026-12-09T10:${String(id % 60).padStart(2, '0')}:00Z`,
  tree: null,
  ...fields
})

const list = (count: number, title = 'flaky'): QuarantineList => ({
  version: 1,
  computedAt: '2026-12-09T09:00:00Z',
  runs: 100,
  tests: Array.from({ length: count }, (_, at) => ({
    runner: 'vitest' as const,
    suite: 'unit',
    project: '',
    file: `src/f${at}.test.ts`,
    titles: ['suite', `${title} ${at}`]
  }))
})

const plan = (world: FakeQuarantineWorld) =>
  planQuarantine(oo, settings).pipe(
    Effect.provideService(QuarantineSource, fakeQuarantineSource(world))
  )

/** The plan, and the lists it passed over, in order. */
const planSkipping = (world: FakeQuarantineWorld) =>
  Effect.gen(function* () {
    const skipped: Array<SkippedList> = []

    const found = yield* planQuarantine(oo, settings, skip =>
      Effect.sync(() => {
        skipped.push(skip)
      })
    ).pipe(Effect.provideService(QuarantineSource, fakeQuarantineSource(world)))

    return { found, skipped }
  })

describe('the trusted lines', () => {
  it('maps each landed tree to the newest commit of its first-parent line', () => {
    const merged: ReadonlyArray<LineCommit> = [
      { sha: 'c3', tree: 't1', parent: 'c2' },
      { sha: 'c9', tree: 't9', parent: 'c1' },
      { sha: 'c2', tree: 't2', parent: 'c1' },
      { sha: 'c1', tree: 't1', parent: null }
    ]

    // c9 is not on the first-parent line (a second parent's commit): its tree did not land.
    expect([...landedTrees([merged])]).toEqual([
      ['t1', 'c3'],
      ['t2', 'c2']
    ])
  })

  it('takes the base then the branches the variable names, spaces or commas apart', () => {
    expect(trustedBranches('main', Option.some('release, next  main'))).toEqual([
      'main',
      'release',
      'next'
    ])
    expect(trustedBranches('main', Option.none())).toEqual(['main'])
  })

  it('keeps gate and trusted-branch runs whose tree landed, pushes and dispatches, ten', () => {
    const landed = landedTrees([line(5, 4, 3, 2, 1)])

    const runs = [
      run(1, { tree: 't1' }),
      run(2, { tree: 't9' }),
      run(3, { tree: 't3', event: 'pull_request' }),
      run(4, { tree: 't4', branch: 'feature' }),
      run(5, { tree: 't5', branch: 'main', event: 'push' }),
      run(6, { tree: 't2', branch: null })
    ]

    expect(candidateRuns(runs, landed, ['main'])).toEqual([
      { run: 5, commit: 'c5' },
      { run: 1, commit: 'c1' }
    ])

    const many = Array.from({ length: 15 }, (_, at) => run(at + 10, { tree: 't1' }))

    expect(candidateRuns(many, landed, ['main'])).toHaveLength(10)
  })
})

describe('planQuarantine', () => {
  it.effect('takes the newest readable list of a run trusted now, its landed commit beside', () =>
    Effect.gen(function* () {
      const found = yield* plan({
        lines: { main: line(3, 2, 1) },
        runs: [run(7, { tree: 't2' }), run(8, { tree: 't3' }), run(9, { tree: 't8' })],
        // Run 8 (newest trusted) published one that is not a list; run 7 a good one; run 9's tree
        // never landed.
        lists: new Map([
          [8, '{"version": 2}'],
          [7, JSON.stringify(list(2))],
          [9, JSON.stringify(list(5))]
        ])
      })

      expect(found).toMatchObject({ applied: true, run: 7, commit: 'c2' })
      expect(found.applied && found.list.tests).toHaveLength(2)
    })
  )

  it.effect('says each list it passes over, run and reason, before an older one', () =>
    Effect.gen(function* () {
      const { found, skipped } = yield* planSkipping({
        lines: { main: line(4, 3, 2, 1) },
        runs: [run(6, { tree: 't1' }), run(7, { tree: 't2' }), run(8, { tree: 't3' })],
        undownloadable: new Set([8]),
        lists: new Map([
          [7, JSON.stringify({ ...list(1), version: 2 })],
          [6, JSON.stringify(list(1))]
        ])
      })

      expect(found).toMatchObject({ applied: true, run: 6, commit: 'c1' })
      expect(skipped.map(skip => skip.run)).toEqual([8, 7])
      expect(skipped[0]?.reason).toBe('its quarantine-list could not be downloaded')
      expect(skipped[1]?.reason).toBe('not a quarantine list: Expected 1 at ["version"]')
      expect(describeSkipped({ run: 7, reason: 'r' })).toBe(
        "quarantine: run 7's list skipped (r): an older one is looked for"
      )
    })
  )

  it.effect('reads the branches the variable names too', () =>
    Effect.gen(function* () {
      const found = yield* plan({
        lines: { main: line(1), release: line(4, 3) },
        variables: { QUARANTINE_BRANCHES: 'release' },
        runs: [run(5, { tree: 't3', branch: 'release', event: 'push' })],
        lists: new Map([[5, JSON.stringify(list(1))]])
      })

      expect(found).toMatchObject({ applied: true, run: 5, commit: 'c3' })
    })
  )

  it.effect('fails open: no runs, no list, nothing readable', () =>
    Effect.gen(function* () {
      expect(yield* plan({ lines: { main: line(1) } })).toEqual({
        applied: false,
        note: 'the runs of verify.yml could not be listed'
      })
      expect(
        yield* plan({ lines: { main: line(1) }, runs: [run(7, { tree: 't1' })] })
      ).toMatchObject({
        applied: false,
        note: 'no run that is trusted now published a readable list'
      })
      // No trusted line readable: no run is trusted.
      expect(
        yield* plan({
          runs: [run(7, { tree: 't1' })],
          lists: new Map([[7, JSON.stringify(list(1))]])
        })
      ).toMatchObject({ applied: false })
    })
  )
})

describe('the dispatch inputs', () => {
  const base = { runner: 'box' }

  it('carry the list, its run and its commit; none as empty inputs', () => {
    const applied: QuarantinePlan = { applied: true, list: list(1), run: 7, commit: 'c2' }

    expect(quarantineInputs(applied, base)).toEqual({
      inputs: {
        runner: 'box',
        quarantine: JSON.stringify(list(1)),
        'quarantine-run': '7',
        'quarantine-commit': 'c2'
      },
      plan: applied
    })
    expect(quarantineInputs({ applied: false, note: 'x' }, base).inputs).toEqual({
      runner: 'box',
      quarantine: '',
      'quarantine-run': '',
      'quarantine-commit': ''
    })
  })

  it('pass a list that names no test by its run and commit only (nothing to leave out)', () => {
    const empty: QuarantinePlan = { applied: true, list: list(0), run: 7, commit: 'c2' }

    expect(quarantineInputs(empty, base).inputs).toEqual({
      runner: 'box',
      quarantine: '',
      'quarantine-run': '7',
      'quarantine-commit': 'c2'
    })
  })

  it("refuse a list whole past GitHub's 65,535 characters of inputs, never cut it", () => {
    // Each test about 160 characters of the inputs' JSON (the list's own, quoted again): 400 tests
    // fit (64,738), 450 do not (72,838).
    const fits: QuarantinePlan = {
      applied: true,
      list: list(400, 'x'.repeat(40)),
      run: 7,
      commit: 'c2'
    }

    const over: QuarantinePlan = {
      applied: true,
      list: list(450, 'x'.repeat(40)),
      run: 7,
      commit: 'c2'
    }

    const kept = quarantineInputs(fits, base)

    expect(JSON.stringify(kept.inputs).length).toBeLessThanOrEqual(dispatchInputsLimit)
    expect(kept.plan).toBe(fits)

    const refused = quarantineInputs(over, base)

    expect(refused.inputs.quarantine).toBe('')
    expect(refused.inputs['quarantine-run']).toBe('')
    expect(refused.plan).toMatchObject({ applied: false })
    expect(describePlan(refused.plan)).toBe(
      [
        "quarantine: no list (the list of run 7 (450 tests) makes the dispatch's inputs 72838",
        "characters, over GitHub's 65535: refused whole): every test runs"
      ].join(' ')
    )
  })
})

describe('declaresQuarantine', () => {
  const workflow = (inputs: string) =>
    ['name: verify', 'on:', '  workflow_dispatch:', '    inputs:', inputs, 'jobs: {}'].join('\n')

  it('is true only for a workflow whose dispatch declares every quarantine input', () => {
    const all = [
      '      runner: {type: string}',
      '      quarantine: {type: string, default: ""}',
      '      quarantine-run: {type: string, default: ""}',
      '      quarantine-commit: {type: string, default: ""}'
    ].join('\n')

    expect(declaresQuarantine(workflow(all))).toBe(true)
    expect(declaresQuarantine(workflow('      quarantine: {type: string}'))).toBe(false)
    expect(declaresQuarantine('on: push\njobs: {}\n')).toBe(false)
    expect(declaresQuarantine('on: [unclosed')).toBe(false)
    // web's verify.yml as it is (its plan a job): no.
    expect(
      declaresQuarantine(
        readFileSync(new URL('../box/testing/workflows/web-verify.yml', import.meta.url), 'utf8')
      )
    ).toBe(false)
  })
})
