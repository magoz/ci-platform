import { parseEnv } from './env.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import type { Types } from 'effect'
import { Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { TestClock } from 'effect/testing'
import { BoxSummary } from '../api/box.ts'
import { BoxCounts, BoxFailure } from '../api/testing/panel-wire.ts'
import type { MinterState } from './files.ts'
import {
  annotationsPath,
  listenerSets,
  finishedListPath,
  jobListPath,
  runListPath,
  runnerListPath,
  runPath
} from './github.ts'
import type { BoxJob, BoxRun } from './github.ts'
import {
  BoxStatus,
  BoxStatusLive,
  boxMayAsk,
  latestFinished,
  listenerBudgets,
  minterConfig,
  parseRunKeys,
  strandedRuns
} from './summary.ts'
import { GitHubTransport } from '../github/transport.ts'
import { fakeBoxFiles, quietHost } from './testing/fake-files.ts'
import { fakeBoxTransport } from './testing/fake-transport.ts'
import { contentsPath } from './workflow.ts'
import type { ListenerQueueFile } from './listener.ts'

// Moved from Panel (`src/lib/data/panel/ci.test.ts`): the answers are JSON values, GitHub is
// `merge-queue`'s transport, tm.sh's queue is `tmEntries` (the status's queues show it), and a
// stranded admitted run is reported.

const now = Date.UTC(2026, 11, 8, 10, 0, 0)

const minute = 60_000

const iso = (time: number) => new Date(time).toISOString()

const config = [
  "CI_REPOS='acme/web acme/catalog'",
  'CI_DEMAND_LABEL=box',
  'CI_LIGHT_LABEL=box-light',
  'CI_FULL_RUNS=2',
  'CI_FAST_RUNS=1',
  'CI_SLOTS=16',
  'CI_NAME_PREFIX=box',
  "CI_DNS='1.1.1.1 9.9.9.9'  # public resolvers"
].join('\n')

const run = (id: number, fields: Partial<BoxRun> = {}): BoxRun => ({
  id,
  display_title: `Run ${id}`,
  event: 'pull_request',
  status: 'in_progress',
  conclusion: null,
  head_branch: `feat/${id}`,
  run_attempt: 1,
  run_started_at: iso(now - 10 * minute),
  updated_at: iso(now - minute),
  html_url: `https://github.com/acme/web/actions/runs/${id}`,
  ...fields
})

const job = (id: number, name: string, fields: Partial<BoxJob> = {}): BoxJob => ({
  id,
  name,
  status: 'queued',
  conclusion: null,
  labels: ['self-hosted', 'box', 'run-1'],
  started_at: null,
  completed_at: null,
  ...fields
})

const runs = (list: ReadonlyArray<BoxRun>): Schema.Json => ({ workflow_runs: list })

const jobs = (list: ReadonlyArray<BoxJob>): Schema.Json => ({ jobs: list })

const minter = (fields: Partial<MinterState> = {}): MinterState => ({
  config,
  admitted: '[]',
  skipped: '[]',
  fullRuns: '2\n',
  polledAt: now - 5000,
  backoffUntil: undefined,
  ...fields
})

// web: the gate's run 1 admitted (static passed, unit running, e2e queued, a hosted job), PR 2
// waiting, PR 3 skipped, run 4 on GitHub's runners (foreign); catalog: PR 5 waiting, listed in
// two lists.
const gateRun = run(1, {
  event: 'workflow_dispatch',
  head_branch: 'gate/pr-821',
  display_title: 'verify',
  run_started_at: iso(now - 20 * minute)
})

const gateJobs = [
  job(11, 'static', {
    status: 'completed',
    conclusion: 'success',
    started_at: iso(now - 8 * minute)
  }),
  job(12, 'unit (all)', { status: 'in_progress', started_at: iso(now - 7 * minute) }),
  job(13, 'e2e (chromium)'),
  job(14, 'quarantine-plan', {
    labels: ['ubuntu-latest'],
    status: 'completed',
    conclusion: 'success'
  })
]

const waitingRun = run(2, { run_started_at: iso(now - 12 * minute), display_title: 'Kit' })

const skippedRun = run(3)

const foreignRun = run(4)

const geoRun = run(5, {
  run_started_at: iso(now - 15 * minute),
  html_url: 'https://github.com/acme/catalog/actions/runs/5'
})

const seed = (files: Files) =>
  Effect.gen(function* () {
    yield* files.setMinter(
      minter({
        admitted: '[{"repo":"acme/web","id":1}]',
        skipped: '[{"repo":"acme/web","id":3}]'
      })
    )
    yield* files.setAnswer(runListPath('acme/web', 'queued'), runs([waitingRun, skippedRun]))
    yield* files.setAnswer(runListPath('acme/web', 'pending'), runs([]))
    yield* files.setAnswer(runListPath('acme/web', 'in_progress'), runs([gateRun, foreignRun]))
    yield* files.setAnswer(runListPath('acme/catalog', 'queued'), runs([geoRun]))
    yield* files.setAnswer(runListPath('acme/catalog', 'in_progress'), runs([geoRun]))
    yield* files.setAnswer(jobListPath('acme/web', 1, 1), jobs(gateJobs))
    yield* files.setAnswer(jobListPath('acme/web', 2, 1), jobs([job(21, 'fast')]))
    yield* files.setAnswer(jobListPath('acme/web', 3, 1), jobs([job(31, 'static')]))
    yield* files.setAnswer(
      jobListPath('acme/web', 4, 1),
      jobs([job(41, 'test', { labels: ['ubuntu-latest'] })])
    )
    yield* files.setAnswer(
      jobListPath('acme/catalog', 5, 1),
      jobs([job(51, 'unit', { labels: ['self-hosted', 'box-light', 'run-5'] })])
    )
    // The minter read catalog's run 5 alone once: its pull request is there.
    yield* files.setAnswer(runPath('acme/catalog', 5), run(5, { pull_requests: [{ number: 64 }] }))
    yield* files.setAnswer(runnerListPath('acme/web'), {
      runners: [
        { name: 'box-1-1', status: 'online', busy: true },
        { name: 'box-2-1', status: 'online', busy: true },
        { name: 'box-3-1', status: 'online', busy: false },
        { name: 'laptop', status: 'online', busy: true }
      ]
    })
    yield* files.setGateStatuses([
      JSON.stringify({
        version: 1,
        repo: 'acme/web',
        pr: 821,
        head: 'a'.repeat(40),
        title: 'Schedules',
        stage: 'gate',
        outcome: 'running',
        startedAt: (now - 25 * minute) / 1000,
        updatedAt: (now - 20 * minute) / 1000,
        pid: 4242,
        dry: false,
        gateRun: 1
      })
    ])
    yield* files.setCommand(4242, 'bash ./tm.sh 821 aaaa')
  })

const setup = Effect.gen(function* () {
  const files = yield* fakeBoxFiles
  const github = yield* fakeBoxTransport

  yield* TestClock.setTime(now)

  const layer = BoxStatusLive.pipe(Layer.provide(Layer.mergeAll(files.layer, github.layer)))

  return { files, github, layer }
})

type Files = Effect.Success<typeof fakeBoxFiles>

type GitHub = Effect.Success<typeof fakeBoxTransport>

/** No gate titles of `merge-queue`'s own: tm.sh's are the only ones. */
const noTitles = () => undefined

/** The summary now, within a layer already built. */
const read = Effect.flatMap(BoxStatus, box => box.summary(noTitles))

/** The summary, which must be there (a minter runs). */
const present = (summary: Option.Option<BoxSummary>) =>
  Option.match(summary, {
    onNone: () => Effect.die('no summary'),
    onSome: Effect.succeed
  })

const summary = (layer: Layer.Layer<BoxStatus>) => read.pipe(Effect.provide(layer))

const finishedFor = (github: GitHub, repo: string, list: ReadonlyArray<BoxRun>) =>
  github.setAnswer(finishedListPath(repo), runs(list))

describe('listenerBudgets', () => {
  it('reads the listener’s classes against their budgets; none without them', () => {
    const queue = (slots: ListenerQueueFile['slots']) => {
      const file: Types.Mutable<ListenerQueueFile> = { version: 2, at: 1, classes: {} }

      if (slots !== undefined) file.slots = slots

      return Option.some<ListenerQueueFile>(file)
    }

    expect(
      listenerBudgets(
        queue({
          budgets: { heavy: 11, light: 3, tail: 2, gateReserve: 6 },
          used: { heavy: 5, light: 2, tail: 0 }
        })
      )
    ).toEqual(
      Option.some({
        heavy: { used: 5, cap: 11 },
        reserve: 6,
        light: { used: 2, cap: 3 },
        tail: { used: 0, cap: 2 }
      })
    )
    expect(listenerBudgets(queue(undefined))).toEqual(Option.none())
    expect(listenerBudgets(Option.none())).toEqual(Option.none())
  })
})

describe('minterConfig', () => {
  it('reads config.env as the shell sources it, the guard holding full runs at one', () => {
    expect(parseEnv(config).get('CI_DNS')).toBe('1.1.1.1 9.9.9.9')
    expect(minterConfig({ config, fullRuns: '1\n' })).toEqual({
      repos: ['acme/web', 'acme/catalog'],
      slots: 16,
      // No CI_LISTENER_SLOTS: every slot the minter's.
      ownSlots: 16,
      fullRuns: 1,
      fastRuns: 1,
      labels: { full: 'box', light: 'box-light', sets: { full: [], light: [] } },
      prefix: 'box',
      listenerPrefix: 'boxl'
    })
    // The listener's sets, from its repositories (and the proofs' tag).
    expect(
      minterConfig({
        config: `${config}\nCI_LISTENER_REPOS='acme/web'\nCI_LISTENER_PREFIX=boxl\n`,
        fullRuns: undefined
      }).labels.sets
    ).toEqual({ full: ['web-gate', 'web-normal', 'web-tail'], light: ['web-light'] })
    expect(listenerSets(['acme/web'], 'proof').light).toEqual(['web-proof-light'])
    // Configured at one, the minter no longer writes `full-runs`: a stale 2 says nothing.
    expect(
      minterConfig({ config: config.replace('CI_FULL_RUNS=2', 'CI_FULL_RUNS=1'), fullRuns: '2\n' })
        .fullRuns
    ).toBe(1)
    expect(minterConfig({ config, fullRuns: undefined }).fullRuns).toBe(2)
    expect(minterConfig({ config: '', fullRuns: undefined })).toMatchObject({
      repos: [],
      fullRuns: 1,
      labels: { full: 'box', light: 'box-light' }
    })
  })

  it('reads the admission state, unreadable as empty', () => {
    expect(parseRunKeys('[{"repo":"acme/web","id":1}]')).toEqual([{ repo: 'acme/web', id: 1 }])
    expect(parseRunKeys('{')).toEqual([])
  })
})

describe('latestFinished', () => {
  const finished = (id: number, conclusion: string, minutesAgo: number) => ({
    repo: 'acme/web',
    run: run(id, { status: 'completed', conclusion, updated_at: iso(now - minutesAgo * minute) })
  })

  it('the latest box run that passed or failed decides the mark; cancelled says nothing', () => {
    const list = [
      finished(1, 'success', 30),
      finished(2, 'failure', 20),
      finished(3, 'cancelled', 1),
      finished(4, 'failure', 2)
    ]

    expect(latestFinished(list, entry => entry.run.id !== 4)).toMatchObject({
      failed: true,
      failure: { run: { id: 2 } }
    })
    expect(
      latestFinished([...list, finished(5, 'success', 5)], entry => entry.run.id !== 4)
    ).toMatchObject({ failed: false, failure: { run: { id: 2 } } })
  })
})

describe('BoxStatus', () => {
  it.effect('answers nothing where no minter runs', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup

      expect(yield* summary(layer)).toEqual(Option.none())
    })
  )

  it.effect("reads the admitted and waiting runs from the minter's answers, no GitHub", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)

      const ci = yield* present(yield* summary(layer))

      expect(ci.running).toEqual([
        {
          repo: 'acme/web',
          id: 1,
          url: 'https://github.com/acme/web/actions/runs/1',
          event: 'gate',
          branch: 'gate/pr-821',
          pr: 821,
          title: 'Schedules',
          class: 'full',
          startedAt: now - 20 * minute,
          runningSince: now - 8 * minute,
          jobs: [
            { name: 'static', state: 'success' },
            { name: 'unit (all)', state: 'running' },
            { name: 'e2e (chromium)', state: 'queued' }
          ],
          // GitHub's own word on the run: no conclusion before it completes.
          status: 'in_progress'
        }
      ])
      // Oldest first; the skipped and the foreign run left out, catalog's listed once.
      expect(ci.waiting.map(entry => [entry.repo, entry.id, entry.pr, entry.class])).toEqual([
        ['acme/catalog', 5, 64, 'light'],
        ['acme/web', 2, undefined, 'full']
      ])
      expect(ci.box).toEqual({
        slots: { used: 2, cap: 16 },
        full: { used: 1, cap: 2 },
        light: { used: 0, cap: 1 },
        minterSlots: 16,
        cpu: { avg10: 0, avg60: 0, avg300: 0 },
        memory: { avg10: 0, avg60: 0, avg300: 0 },
        swap: { used: 0, total: quietHost.swap?.total ?? 0 }
      })
      expect(ci.stranded).toEqual([])
      expect(ci.polledAt).toBe(now - 5000)
      // Only what the minter never reads: web's pull request 2 (once), the finished runs.
      expect(yield* github.calls).toEqual([
        runPath('acme/web', 2),
        finishedListPath('acme/web'),
        finishedListPath('acme/catalog')
      ])
    })
  )

  it.effect(
    'shares a summary for 10 s; finished runs and a failed PR lookup are read again a minute later',
    () =>
      Effect.gen(function* () {
        const { files, github, layer } = yield* setup

        yield* seed(files)

        yield* Effect.gen(function* () {
          yield* read
          yield* TestClock.adjust('5 seconds')
          yield* read

          expect(yield* github.calls).toHaveLength(3)

          yield* TestClock.adjust('10 seconds')
          yield* read

          expect(yield* github.calls).toHaveLength(3)

          yield* TestClock.adjust('1 minute')
          // The minter polled meanwhile.
          yield* files.setMinter(
            minter({
              admitted: '[{"repo":"acme/web","id":1}]',
              skipped: '[{"repo":"acme/web","id":3}]',
              polledAt: now + 70_000
            })
          )
          yield* read

          expect((yield* github.calls).slice(3)).toEqual([
            runPath('acme/web', 2),
            finishedListPath('acme/web'),
            finishedListPath('acme/catalog')
          ])
        }).pipe(Effect.provide(layer))
      })
  )

  it.effect("reads a run's workflow file once per commit: its name and stages shown", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup
      const path = '.github/workflows/verify.yml'
      const workflow = { name: 'verify', path, head_sha: 'c'.repeat(40) }
      const file = contentsPath('acme/web', path, workflow.head_sha)

      yield* seed(files)
      // The gate's run and the waiting PR run at the same commit; catalog's file not there.
      yield* files.setAnswer(
        runListPath('acme/web', 'queued'),
        runs([{ ...waitingRun, ...workflow }, skippedRun])
      )
      yield* files.setAnswer(
        runListPath('acme/web', 'in_progress'),
        runs([{ ...gateRun, ...workflow }, foreignRun])
      )
      yield* files.setAnswer(
        runListPath('acme/catalog', 'queued'),
        runs([{ ...geoRun, ...workflow }])
      )
      yield* github.setAnswer(file, {
        sha: 'blob1',
        encoding: 'base64',
        content: Base64.encode('jobs:\n  static: {}\n  unit:\n    needs: static\n')
      })

      const stages = [
        { job: 'static', name: 'static' },
        { job: 'unit', name: 'unit', needs: ['static'] }
      ]

      const reads = Effect.map(github.calls, calls =>
        calls.filter(call => call.includes('/contents/'))
      )

      yield* Effect.gen(function* () {
        const ci = yield* present(yield* read)

        expect(ci.running[0]).toMatchObject({ id: 1, workflow: 'verify', stages })
        expect(ci.waiting.map(each => [each.id, each.workflow, each.stages])).toEqual([
          [5, 'verify', undefined],
          [2, 'verify', stages]
        ])
        expect(yield* reads).toEqual([file, contentsPath('acme/catalog', path, workflow.head_sha)])

        // Kept, and GitHub's 404 is its final word: neither read again, a minute later either.
        yield* TestClock.adjust('15 seconds')
        yield* read
        yield* TestClock.adjust('1 minute')
        yield* read

        expect(yield* reads).toHaveLength(2)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect(
    'keeps a file too large to send as no stages; tries one the rate limit kept again',
    () =>
      Effect.gen(function* () {
        const { files, github, layer } = yield* setup
        const path = '.github/workflows/verify.yml'
        const workflow = { name: 'verify', path, head_sha: 'd'.repeat(40) }
        const large = contentsPath('acme/web', path, workflow.head_sha)

        yield* seed(files)
        yield* files.setAnswer(
          runListPath('acme/web', 'in_progress'),
          runs([{ ...gateRun, ...workflow }, foreignRun])
        )
        // 1 MB and up: GitHub sends the file's blob, not its content.
        yield* github.setAnswer(large, { sha: 'blob2', encoding: 'none', content: '' })
        yield* github.setRateLimited(now + 30_000)

        const reads = Effect.map(github.calls, calls =>
          calls.filter(call => call.includes('/contents/'))
        )

        yield* Effect.gen(function* () {
          // Rate limited: not asked, tried again a minute later.
          expect((yield* present(yield* read)).running[0]?.stages).toBeUndefined()
          expect(yield* reads).toEqual([])

          yield* TestClock.adjust('1 minute')
          yield* github.setRateLimited(undefined)
          expect((yield* present(yield* read)).running[0]?.stages).toBeUndefined()
          expect(yield* reads).toEqual([large])

          // Too large: final, never asked again.
          yield* TestClock.adjust('2 minutes')
          yield* read

          expect(yield* reads).toEqual([large])
        }).pipe(Effect.provide(layer))
      })
  )

  it.effect("learns a gate workflow's stages at main's tip, read again a minute later", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup
      const path = '.github/workflows/verify.yml'
      const verify = { repo: 'acme/web', path, ref: 'main' }
      const absent = { repo: 'acme/catalog', path, ref: 'main' }
      const tip = contentsPath(verify.repo, verify.path, verify.ref)
      const none = contentsPath(absent.repo, absent.path, absent.ref)

      yield* seed(files)
      yield* github.setAnswer(tip, {
        sha: 'blob3',
        encoding: 'base64',
        content: Base64.encode('jobs:\n  static: {}\n  test:\n    needs: [static]\n')
      })

      const reads = Effect.map(github.calls, calls =>
        calls.filter(call => call.includes('/contents/'))
      )

      yield* Effect.gen(function* () {
        const box = yield* BoxStatus

        expect(yield* box.gateStages(verify)).toBeUndefined()

        yield* box.summary(noTitles, [verify, absent])

        expect(yield* box.gateStages(verify)).toEqual([
          { job: 'static', name: 'static' },
          { job: 'test', name: 'test', needs: ['static'] }
        ])
        expect(yield* box.gateStages(absent)).toBeUndefined()
        expect(yield* reads).toEqual([tip, none])

        // Within the minute: kept.
        yield* TestClock.adjust('15 seconds')
        yield* box.summary(noTitles, [verify, absent])

        expect(yield* reads).toHaveLength(2)

        // A minute on, the tip again (a free 304 when unchanged); the absent one after ten.
        yield* TestClock.adjust('1 minute')
        yield* box.summary(noTitles, [verify, absent])

        expect((yield* reads).slice(2)).toEqual([tip])

        yield* TestClock.adjust('10 minutes')
        yield* box.summary(noTitles, [verify, absent])

        expect((yield* reads).slice(3)).toEqual([tip, none])
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect('tries a gate tip GitHub did not answer again a minute later, keeping its stages', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup
      const verify = { repo: 'acme/web', path: '.github/workflows/verify.yml', ref: 'main' }
      const tip = contentsPath(verify.repo, verify.path, verify.ref)
      const stages = [{ job: 'static', name: 'static' }]

      yield* seed(files)
      yield* github.setAnswer(tip, {
        sha: 'blob4',
        encoding: 'base64',
        content: Base64.encode('jobs:\n  static: {}\n')
      })

      const reads = Effect.map(github.calls, calls => calls.filter(call => call === tip))

      yield* Effect.gen(function* () {
        const box = yield* BoxStatus

        yield* box.summary(noTitles, [verify])

        expect(yield* box.gateStages(verify)).toEqual(stages)

        // A minute on, no answer (a reset connection): the stages kept, asked again a minute later.
        yield* github.setUnreachable(tip, true)
        yield* TestClock.adjust('1 minute')
        yield* box.summary(noTitles, [verify])

        expect(yield* reads).toHaveLength(2)
        expect(yield* box.gateStages(verify)).toEqual(stages)

        yield* github.setUnreachable(tip, false)
        yield* TestClock.adjust('15 seconds')
        yield* box.summary(noTitles, [verify])

        expect(yield* reads).toHaveLength(2)

        yield* TestClock.adjust('1 minute')
        yield* box.summary(noTitles, [verify])

        expect(yield* reads).toHaveLength(3)
        expect(yield* box.gateStages(verify)).toEqual(stages)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect('asks GitHub for the lists and the admitted runs once the minter stops polling', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      yield* files.setMinter(
        minter({ admitted: '[{"repo":"acme/web","id":1}]', polledAt: now - 2 * minute })
      )
      yield* github.setAnswer(runListPath('acme/web', 'in_progress'), runs([gateRun]))
      yield* github.setAnswer(
        jobListPath('acme/web', 1, 1),
        jobs(gateJobs.map(entry => ({ ...entry, status: 'completed', conclusion: 'success' })))
      )

      const ci = yield* present(yield* summary(layer))
      const calls = yield* github.calls

      expect(ci.running[0]?.jobs.map(entry => entry.state)).toEqual([
        'success',
        'success',
        'success'
      ])
      expect(calls).toContain(runListPath('acme/catalog', 'queued'))
      expect(calls).toContain(jobListPath('acme/web', 1, 1))
      // A waiting run's kept jobs only place it in the queue.
      expect(calls).not.toContain(jobListPath('acme/web', 2, 1))
      expect(calls).not.toContain(jobListPath('acme/catalog', 5, 1))
    })
  )

  it.effect('marks the latest finished box run failed, with its job and cause, read once', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)

      const failed = run(9, {
        status: 'completed',
        conclusion: 'failure',
        display_title: 'Agents list',
        updated_at: iso(now - 3 * minute)
      })

      yield* finishedFor(github, 'acme/web', [
        run(8, { status: 'completed', conclusion: 'success', updated_at: iso(now - 9 * minute) }),
        failed,
        // On GitHub's runners: not the box's.
        run(10, { status: 'completed', conclusion: 'success', updated_at: iso(now - minute) })
      ])
      yield* files.setAnswer(jobListPath('acme/web', 8, 1), jobs([job(81, 'static')]))
      yield* files.setAnswer(jobListPath('acme/web', 9, 1), jobs([job(91, 'static')]))
      yield* files.setAnswer(
        jobListPath('acme/web', 10, 1),
        jobs([job(101, 'static', { labels: ['ubuntu-latest'] })])
      )
      yield* github.setAnswer(
        jobListPath('acme/web', 9, 1),
        jobs([
          job(91, 'static', { status: 'completed', conclusion: 'success' }),
          job(92, 'e2e (chromium)', {
            status: 'completed',
            conclusion: 'failure',
            steps: [
              { name: 'Set up job', conclusion: 'success' },
              { name: 'Run e2e', conclusion: 'failure' }
            ]
          })
        ])
      )
      yield* github.setAnswer(annotationsPath('acme/web', 92), [
        {
          path: '.github',
          start_line: 1,
          annotation_level: 'failure',
          message: 'Process completed with exit code 1.',
          title: null
        },
        {
          path: 'e2e/runner.test.ts',
          start_line: 42,
          annotation_level: 'failure',
          message: 'expected 5054 to be less than 5000\n  at …',
          title: 'stops waiting when a navigation ends'
        }
      ])

      yield* Effect.gen(function* () {
        const ci = yield* present(yield* read)

        expect(ci.failed).toBe(true)
        expect(ci.latestFailure).toEqual({
          repo: 'acme/web',
          id: 9,
          url: 'https://github.com/acme/web/actions/runs/9',
          event: 'pull_request',
          branch: 'feat/9',
          pr: undefined,
          title: 'Agents list',
          at: now - 3 * minute,
          job: 'e2e (chromium)',
          step: 'Run e2e',
          test: 'e2e/runner.test.ts:42 › stops waiting when a navigation ends',
          message: 'expected 5054 to be less than 5000'
        })

        // A newer pass clears the mark; the failure stays the latest failure, not read again.
        yield* finishedFor(github, 'acme/web', [
          run(11, { status: 'completed', conclusion: 'success', updated_at: iso(now) }),
          failed
        ])
        yield* files.setAnswer(jobListPath('acme/web', 11, 1), jobs([job(111, 'static')]))
        yield* TestClock.adjust('2 minutes')

        const later = yield* present(yield* read)
        const calls = yield* github.calls

        expect(later.failed).toBe(false)
        expect(later.latestFailure?.id).toBe(9)
        expect(calls.filter(path => path === jobListPath('acme/web', 9, 1))).toHaveLength(1)
        expect(calls.filter(path => path === annotationsPath('acme/web', 92))).toHaveLength(1)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect('reads a run the minter has not read yet from GitHub, again only after a minute', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      // Every slot busy: the minter stopped polling, and a run came after its last look.
      yield* files.setMinter(
        minter({ admitted: '[{"repo":"acme/web","id":1}]', polledAt: now - 3 * minute })
      )

      const late = run(7, { run_started_at: iso(now - minute), display_title: 'Late' })

      yield* github.setAnswer(runListPath('acme/web', 'queued'), runs([waitingRun, late]))
      yield* github.setAnswer(jobListPath('acme/web', 7, 1), jobs([job(71, 'static')]))

      yield* Effect.gen(function* () {
        const ci = yield* present(yield* read)

        expect(ci.waiting.map(entry => entry.id)).toEqual([5, 2, 7])

        yield* TestClock.adjust('15 seconds')
        yield* read
        yield* TestClock.adjust('1 minute')
        yield* read

        const reads = (yield* github.calls).filter(path => path === jobListPath('acme/web', 7, 1))

        expect(reads).toHaveLength(2)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect(
    "shows the listener's runs admitted, their jobs from GitHub, outside the minter's caps",
    () =>
      Effect.gen(function* () {
        const { files, github, layer } = yield* setup

        yield* seed(files)
        yield* files.setMinter(
          minter({
            config: `${config}\nCI_LISTENER_REPOS='acme/web'\nCI_LISTENER_PREFIX=boxl\n`,
            admitted: '[{"repo":"acme/web","id":1}]'
          })
        )

        // A normal run on the listener's sets (BOX_POOL): the minter read its jobs once, queued,
        // and never again (their labels are none of its own).
        const pooled = run(8, { run_started_at: iso(now - 6 * minute), display_title: 'Pooled' })
        const gateLabel = { labels: ['web-normal'] }

        yield* files.setAnswer(
          runListPath('acme/web', 'in_progress'),
          runs([gateRun, foreignRun, pooled])
        )
        yield* files.setAnswer(jobListPath('acme/web', 8, 1), jobs([job(81, 'static', gateLabel)]))
        yield* github.setAnswer(
          jobListPath('acme/web', 8, 1),
          jobs([
            job(81, 'static', {
              ...gateLabel,
              status: 'in_progress',
              started_at: iso(now - 5 * minute)
            }),
            job(82, 'test', { labels: ['web-tail'] })
          ])
        )
        yield* files.setAnswer(runnerListPath('acme/web'), {
          runners: [
            { name: 'box-1-1', status: 'online', busy: true },
            { name: 'boxl-9-1', status: 'online', busy: true },
            { name: 'boxl-10-1', status: 'online', busy: false }
          ]
        })
        yield* files.setQueue({
          listener: JSON.stringify({
            version: 2,
            at: now / 1000,
            repos: ['acme/web'],
            classes: {
              normal: {
                assigned: [],
                starting: [],
                running: [
                  {
                    repo: 'acme/web',
                    run: 8,
                    job: 'static',
                    class: 'normal',
                    set: 'web-normal',
                    firstSeen: iso(now - 6 * minute),
                    runner: 'boxl-9-1',
                    slot: 9
                  }
                ]
              }
            }
          })
        })

        const ci = yield* present(yield* summary(layer))
        const shown = ci.running.find(entry => entry.id === 8)

        expect(shown).toMatchObject({
          class: 'full',
          runningSince: now - 5 * minute,
          jobs: [
            { name: 'static', state: 'running' },
            { name: 'test', state: 'queued' }
          ]
        })
        // Both pools' busy runners take slots; the minter's caps count its own admitted run only.
        expect(ci.box.slots).toEqual({ used: 2, cap: 16 })
        expect(ci.box.full).toEqual({ used: 1, cap: 2 })
        expect(yield* github.calls).toContain(jobListPath('acme/web', 8, 1))
      })
  )

  it.effect('asks GitHub nothing while the minter backs off after a rate limit', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      yield* files.setMinter(
        minter({
          admitted: '[{"repo":"acme/web","id":1}]',
          skipped: '[{"repo":"acme/web","id":3}]',
          backoffUntil: now + 5 * minute
        })
      )

      const ci = yield* present(yield* summary(layer))

      // From the minter's answers alone.
      expect(ci.running.map(entry => entry.id)).toEqual([1])
      expect(yield* github.calls).toEqual([])
    })
  )

  it.effect('tries a failed lookup again a minute later, not on every summary', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      // GitHub holds requests back: the dashboard does not even ask (the hold is in the usage).
      yield* github.setRateLimited(now + 30_000)

      yield* Effect.gen(function* () {
        const first = yield* present(yield* read)

        expect(first.waiting.find(entry => entry.id === 2)?.pr).toBeUndefined()

        yield* github.setRateLimited(undefined)
        yield* github.setAnswer(
          runPath('acme/web', 2),
          run(2, { pull_requests: [{ number: 808 }] })
        )
        yield* TestClock.adjust('15 seconds')
        yield* read

        const prReads = () =>
          Effect.map(github.calls, calls => calls.filter(path => path === runPath('acme/web', 2)))

        expect(yield* prReads()).toHaveLength(0)

        yield* TestClock.adjust('1 minute')

        const later = yield* present(yield* read)

        expect(yield* prReads()).toHaveLength(1)
        expect(later.waiting.find(entry => entry.id === 2)?.pr).toBe(808)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("reads a failure's job again a minute after a failed read, not every summary", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)

      const failed = run(9, {
        status: 'completed',
        conclusion: 'failure',
        updated_at: iso(now - 3 * minute)
      })

      yield* finishedFor(github, 'acme/web', [failed])
      yield* files.setAnswer(jobListPath('acme/web', 9, 1), jobs([job(91, 'static')]))

      const jobReads = Effect.map(github.calls, calls =>
        calls.filter(path => path === jobListPath('acme/web', 9, 1))
      )

      yield* Effect.gen(function* () {
        const first = yield* present(yield* read)

        expect(first.latestFailure?.job).toBeUndefined()

        yield* github.setAnswer(
          jobListPath('acme/web', 9, 1),
          jobs([job(91, 'static', { status: 'completed', conclusion: 'failure' })])
        )
        yield* github.setAnswer(annotationsPath('acme/web', 91), [])
        yield* TestClock.adjust('15 seconds')
        yield* read

        expect(yield* jobReads).toHaveLength(1)

        yield* TestClock.adjust('1 minute')

        const later = yield* present(yield* read)

        expect(yield* jobReads).toHaveLength(2)
        expect(later.latestFailure?.job).toBe('static')
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("keeps a failure's job when its annotations fail; a retry asks for those only", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      yield* finishedFor(github, 'acme/web', [
        run(9, { status: 'completed', conclusion: 'failure', updated_at: iso(now - 3 * minute) })
      ])
      yield* files.setAnswer(jobListPath('acme/web', 9, 1), jobs([job(91, 'static')]))
      yield* github.setAnswer(
        jobListPath('acme/web', 9, 1),
        jobs([
          job(92, 'e2e', {
            status: 'completed',
            conclusion: 'failure',
            steps: [{ name: 'Run e2e', conclusion: 'failure' }]
          })
        ])
      )

      const reads = (path: string) =>
        Effect.map(github.calls, calls => calls.filter(call => call === path).length)

      yield* Effect.gen(function* () {
        const first = yield* present(yield* read)

        expect(first.latestFailure).toMatchObject({ job: 'e2e', step: 'Run e2e' })
        expect(first.latestFailure?.test).toBeUndefined()

        yield* github.setAnswer(annotationsPath('acme/web', 92), [
          {
            path: 'e2e/a.test.ts',
            start_line: 3,
            annotation_level: 'failure',
            message: 'boom',
            title: null
          }
        ])
        yield* TestClock.adjust('15 seconds')

        const meanwhile = yield* present(yield* read)

        expect(meanwhile.latestFailure?.job).toBe('e2e')
        expect(yield* reads(annotationsPath('acme/web', 92))).toBe(1)

        yield* TestClock.adjust('1 minute')

        const later = yield* present(yield* read)

        expect(later.latestFailure).toMatchObject({
          job: 'e2e',
          step: 'Run e2e',
          test: 'e2e/a.test.ts:3',
          message: 'boom'
        })
        expect(yield* reads(jobListPath('acme/web', 9, 1))).toBe(1)
        expect(yield* reads(annotationsPath('acme/web', 92))).toBe(2)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("asks GitHub with the minter's ETag for a path it kept", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files)
      yield* files.setMinter(
        minter({ admitted: '[{"repo":"acme/web","id":1}]', polledAt: now - 3 * minute })
      )
      yield* files.setAnswer(runListPath('acme/web', 'pending'), runs([]), 'W/"kept"')

      yield* summary(layer)

      const calls = yield* github.calls
      const seeds = yield* github.seeds

      expect(seeds[calls.indexOf(runListPath('acme/web', 'pending'))]).toBe('W/"kept"')
      expect(seeds[calls.indexOf(runListPath('acme/web', 'queued'))]).toBeUndefined()
    })
  )

  it.effect("shows a tm.sh gate whose process is gone as stopped; its title, then GitHub's", () =>
    Effect.gen(function* () {
      const { files, layer } = yield* setup

      yield* seed(files)
      yield* files.setCommand(4242, 'vim notes.md')

      yield* Effect.gen(function* () {
        const box = yield* BoxStatus

        expect((yield* box.tmEntries)[0]?.outcome).toBe('stopped')
        expect((yield* present(yield* read)).running[0]?.title).toBe('Schedules')

        yield* files.setGateStatuses(undefined)
        yield* TestClock.adjust('11 seconds')

        const later = yield* present(yield* read)

        expect(yield* box.tmEntries).toEqual([])
        // No title from any gate: GitHub's own.
        expect(later.running[0]?.title).toBe('verify')
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("names a gate run by merge-queue's own entry's title first", () =>
    Effect.gen(function* () {
      const { files, layer } = yield* setup

      yield* seed(files)

      const titled = yield* Effect.flatMap(BoxStatus, box =>
        box.summary((repo, pr) =>
          repo === 'acme/web' && pr === 821 ? 'From merge-queue' : undefined
        )
      ).pipe(Effect.provide(layer))

      expect((yield* present(titled)).running[0]?.title).toBe('From merge-queue')
    })
  )

  it.effect('reports an admitted run of a repository the minter no longer mints for', () =>
    Effect.gen(function* () {
      const { files, layer } = yield* setup

      yield* seed(files)
      // acme/draw-ing renamed to acme/drawing: its admitted run holds a slot.
      yield* files.setMinter(
        minter({ admitted: '[{"repo":"acme/web","id":1},{"repo":"acme/draw-ing","id":70}]' })
      )

      const ci = yield* present(yield* summary(layer))

      expect(ci.stranded).toEqual([{ repo: 'acme/draw-ing', id: 70 }])
      // It holds an admission: the full runs' count says so.
      expect(ci.box.full).toEqual({ used: 2, cap: 2 })
      expect(ci.running.map(entry => entry.id)).toEqual([1])
      expect(
        strandedRuns(parseRunKeys('[{"repo":"acme/app","id":3}]'), minterConfig(minter()))
      ).toEqual([{ repo: 'acme/app', id: 3 }])
      // A config.env with no readable CI_REPOS says nothing is stranded.
      expect(
        strandedRuns(
          parseRunKeys('[{"repo":"acme/app","id":3}]'),
          minterConfig({ config: '', fullRuns: undefined })
        )
      ).toEqual([])
    })
  )

  it.effect(
    "stops asking GitHub once the dashboard's share of the budget is used; gates go on",
    () =>
      Effect.gen(function* () {
        const { files, github, layer } = yield* setup

        yield* seed(files)
        // The minter stopped polling: the lists, the runners and the finished runs are all asked.
        yield* files.setMinter(
          minter({ admitted: '[{"repo":"acme/web","id":1}]', polledAt: now - 3 * minute })
        )
        // A budget of 9: the dashboard's third is 3.
        yield* github.setBudget(9)

        const ci = yield* present(yield* summary(layer))

        expect(yield* github.calls).toHaveLength(3)
        // What it did not ask, it read from the minter's kept answers.
        expect(ci.running.map(entry => entry.id)).toEqual([1])

        // A gate's request still goes through: the rest of the budget is the gates'.
        yield* github.setAnswer('repos/acme/web/pulls/5', { number: 5 })

        const gate = yield* Effect.flatMap(GitHubTransport, transport =>
          transport.request({ method: 'GET', path: 'repos/acme/web/pulls/5' })
        ).pipe(Effect.provide(github.layer))

        expect(gate.status).toBe(200)
        expect(
          boxMayAsk(
            { used: 2, budget: 9, remaining: Option.none(), blockedUntil: Option.none() },
            now
          )
        ).toBe(true)
        expect(
          boxMayAsk(
            { used: 3, budget: 9, remaining: Option.none(), blockedUntil: Option.none() },
            now
          )
        ).toBe(false)
        expect(
          boxMayAsk(
            { used: 0, budget: 9, remaining: Option.none(), blockedUntil: Option.some(now + 1) },
            now
          )
        ).toBe(false)
      })
  )

  it.effect('serves the last summary at once, a fresh one computed behind it once past 10 s', () =>
    Effect.gen(function* () {
      const { files, layer } = yield* setup

      yield* seed(files)

      yield* Effect.gen(function* () {
        const box = yield* BoxStatus
        const first = yield* present(yield* box.latest(noTitles))

        expect(first.at).toBe(now)

        yield* TestClock.adjust('15 seconds')

        // Stale: served as it is; the refresh runs behind it.
        expect((yield* present(yield* box.latest(noTitles))).at).toBe(now)

        // The refresh, once done, is what the next look sees.
        const fresh = yield* present(yield* box.summary(noTitles))

        expect(fresh.at).toBe(now + 15_000)
        expect((yield* present(yield* box.latest(noTitles))).at).toBe(now + 15_000)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect(
    'is what Panel reads of it, as the API sends it (its wire.ts): the counts, the latest failure',
    () =>
      Effect.gen(function* () {
        const { files, github, layer } = yield* setup

        yield* seed(files)
        yield* finishedFor(github, 'acme/web', [
          run(9, { status: 'completed', conclusion: 'failure', updated_at: iso(now - minute) })
        ])
        yield* files.setAnswer(jobListPath('acme/web', 9, 1), jobs([job(91, 'static')]))

        const ci = yield* present(yield* summary(layer))
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(BoxSummary))(ci)

        const panel = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({ box: BoxCounts, latestFailure: Schema.optionalKey(BoxFailure) })
          )
        )(json)

        expect(json).not.toContain('null')
        expect(panel.latestFailure?.id).toBe(9)
        expect(panel.box.slots).toEqual({ used: 2, cap: 16 })
      })
  )
})
