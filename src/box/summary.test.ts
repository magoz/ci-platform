import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer, Option } from 'effect'
import type { Types } from 'effect'
import { Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { TestClock } from 'effect/testing'
import { BoxSummary } from '../api/box.ts'
import { BoxCounts, BoxFailure } from '../api/testing/panel-wire.ts'
import { annotationsPath, finishedListPath, jobListPath, runPath } from './github.ts'
import type { BoxJob, BoxRun } from './github.ts'
import { BoxStatus, BoxStatusLive, boxMayAsk, latestFinished, listenerBudgets } from './summary.ts'
import { fakeBoxFiles, quietHost } from './testing/fake-files.ts'
import { fakeBoxTransport } from './testing/fake-transport.ts'
import { contentsPath } from './workflow.ts'
import type { ListenerQueueFile } from './listener.ts'

// Moved from Panel (`src/lib/data/panel/ci.test.ts`): the answers are JSON values, GitHub is
// `merge-queue`'s transport, tm.sh's queue is `tmEntries` (the status's queues show it). The runs
// are the listener's (its queue.json), each read from GitHub.

const now = Date.UTC(2026, 11, 8, 10, 0, 0)

const minute = 60_000

const iso = (time: number) => new Date(time).toISOString()

const config = ["CI_LISTENER_REPOS='acme/web acme/catalog'", 'CI_SLOTS=16'].join('\n')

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
  labels: ['web-gate'],
  started_at: null,
  completed_at: null,
  ...fields
})

const runs = (list: ReadonlyArray<BoxRun>): Schema.Json => ({ workflow_runs: list })

const jobs = (list: ReadonlyArray<BoxJob>): Schema.Json => ({ jobs: list })

type HeldJob = ListenerQueueFile['classes'][string]['assigned'][number]

/** A job as the listener's queue holds it (a waiting one says why it waits). */
const held = (repo: string, id: number, name: string, set: string, wait?: string): HeldJob => {
  const entry: Types.Mutable<HeldJob> = {
    repo,
    run: id,
    job: name,
    class: set.slice(set.lastIndexOf('-') + 1),
    set,
    firstSeen: iso(now - 5 * minute)
  }

  if (wait !== undefined) entry.wait = wait

  return entry
}

// The listener now: web's gate run 1 holding two runners (unit running, e2e starting), PR run 2
// waiting for the normal budget, catalog's light run 5 waiting for a slot.
const listener = (at = now / 1000 - 5, waiting2?: string): ListenerQueueFile => ({
  version: 2,
  at,
  repos: ['acme/web', 'acme/catalog'],
  classes: {
    gate: {
      assigned: [],
      starting: [held('acme/web', 1, 'e2e (chromium)', 'web-gate')],
      running: [held('acme/web', 1, 'unit (all)', 'web-gate')]
    },
    normal: {
      assigned: [held('acme/web', 2, 'db', 'web-normal', waiting2 ?? 'budget')],
      starting: [],
      running: []
    },
    light: {
      assigned: [held('acme/catalog', 5, 'unit', 'catalog-light', 'slot')],
      starting: [],
      running: []
    }
  },
  slots: {
    budgets: { heavy: 11, light: 3, tail: 2, gateReserve: 6 },
    used: { heavy: 2, light: 0, tail: 0 }
  }
})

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

const waitingRun = run(2, {
  run_started_at: iso(now - 12 * minute),
  display_title: 'Kit',
  status: 'queued',
  pull_requests: [{ number: 808 }]
})

const catalogRun = run(5, {
  run_started_at: iso(now - 15 * minute),
  status: 'queued',
  html_url: 'https://github.com/acme/catalog/actions/runs/5'
})

type Files = Effect.Success<typeof fakeBoxFiles>

type GitHub = Effect.Success<typeof fakeBoxTransport>

const seed = (files: Files, github: GitHub) =>
  Effect.gen(function* () {
    yield* files.setConfig(config)
    yield* files.setListener(JSON.stringify(listener()))
    yield* github.setAnswer(runPath('acme/web', 1), gateRun)
    yield* github.setAnswer(jobListPath('acme/web', 1, 1), jobs(gateJobs))
    yield* github.setAnswer(runPath('acme/web', 2), waitingRun)
    yield* github.setAnswer(
      jobListPath('acme/web', 2, 1),
      jobs([job(21, 'db', { labels: ['web-normal'] })])
    )
    yield* github.setAnswer(runPath('acme/catalog', 5), catalogRun)
    yield* github.setAnswer(
      jobListPath('acme/catalog', 5, 1),
      jobs([job(51, 'unit', { labels: ['catalog-light'] })])
    )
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

/** No gate titles of `merge-queue`'s own: tm.sh's are the only ones. */
const noTitles = () => undefined

/** The summary now, within a layer already built. */
const read = Effect.flatMap(BoxStatus, box => box.summary(noTitles))

/** The summary, which must be there (a runner is installed). */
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

describe('boxMayAsk', () => {
  it('asks within a third of the budget, and never while GitHub holds requests back', () => {
    const usage = { used: 499, budget: 1500, remaining: Option.none(), blockedUntil: Option.none() }

    expect(boxMayAsk(usage, now)).toBe(true)
    expect(boxMayAsk({ ...usage, used: 500 }, now)).toBe(false)
    expect(boxMayAsk({ ...usage, blockedUntil: Option.some(now + 1) }, now)).toBe(false)
  })
})

describe('BoxStatus', () => {
  it.effect('answers nothing where no runner is installed (no config.env)', () =>
    Effect.gen(function* () {
      const { files, layer } = yield* setup

      yield* files.setListener(JSON.stringify(listener()))

      expect(yield* summary(layer)).toEqual(Option.none())
    })
  )

  it.effect("shows the listener's runs as GitHub answers them, admitted then waiting", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)

      const ci = yield* present(yield* summary(layer))

      expect(ci.running).toEqual([
        {
          repo: 'acme/web',
          id: 1,
          url: 'https://github.com/acme/web/actions/runs/1',
          event: 'gate',
          branch: 'gate/pr-821',
          pr: 821,
          // tm.sh's title for the gated pull request (the run's own is `verify`).
          title: 'Schedules',
          class: 'full',
          startedAt: now - 20 * minute,
          runningSince: now - 8 * minute,
          // Its jobs on the box only: GitHub's hosted job left out.
          jobs: [
            { name: 'static', state: 'success' },
            { name: 'unit (all)', state: 'running' },
            { name: 'e2e (chromium)', state: 'queued' }
          ],
          status: 'in_progress'
        }
      ])
      // In the listener's order: the normal run, then the light one.
      expect(ci.waiting.map(entry => [entry.repo, entry.id, entry.class, entry.pr])).toEqual([
        ['acme/web', 2, 'full', 808],
        ['acme/catalog', 5, 'light', undefined]
      ])
      expect(ci.waiting[1]?.url).toBe('https://github.com/acme/catalog/actions/runs/5')
      // The slots holding a runner (unit running, e2e starting) out of CI_SLOTS; the budgets.
      expect(ci.box).toEqual({
        slots: { used: 2, cap: 16 },
        listener: {
          heavy: { used: 2, cap: 11 },
          reserve: 6,
          light: { used: 0, cap: 3 },
          tail: { used: 0, cap: 2 }
        },
        ...quietHost
      })
      expect(ci.failed).toBe(false)
      expect(ci.latestFailure).toBeUndefined()
    })
  )

  it.effect('shows no runs and no budgets while the listener does not run (its queue stale)', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      yield* files.setListener(JSON.stringify(listener(now / 1000 - 120)))

      const ci = yield* present(yield* summary(layer))

      expect(ci.running).toEqual([])
      expect(ci.waiting).toEqual([])
      expect(ci.box.slots).toEqual({ used: 0, cap: 16 })
      expect(ci.box.listener).toBeUndefined()
      expect((yield* github.calls).filter(path => path.startsWith(runPath('acme/web', 1)))).toEqual(
        []
      )
    })
  )

  it.effect("keeps a run's last answer while GitHub fails; one never read waits until it is", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      yield* github.setUnreachable(runPath('acme/catalog', 5), true)

      yield* Effect.gen(function* () {
        const first = yield* present(yield* read)

        expect(first.waiting.map(entry => entry.id)).toEqual([2])

        // Run 2's reads fail now: shown as last read; run 5 read at last.
        yield* github.setUnreachable(runPath('acme/catalog', 5), false)
        yield* github.setUnreachable(runPath('acme/web', 2), true)
        yield* github.setUnreachable(jobListPath('acme/web', 2, 1), true)
        yield* TestClock.adjust('11 seconds')

        const later = yield* present(yield* read)

        expect(later.waiting.map(entry => [entry.id, entry.pr, entry.jobs])).toEqual([
          [2, 808, [{ name: 'db', state: 'queued' }]],
          [5, undefined, [{ name: 'unit', state: 'queued' }]]
        ])
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("shows the listener's jobs of a run whose jobs GitHub has not answered", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      yield* github.setAnswer(jobListPath('acme/web', 1, 1), undefined)

      const ci = yield* present(yield* summary(layer))

      expect(ci.running[0]).toMatchObject({
        id: 1,
        class: 'full',
        jobs: [
          { name: 'e2e (chromium)', state: 'queued' },
          { name: 'unit (all)', state: 'running' }
        ]
      })
      expect(ci.running[0]?.runningSince).toBeUndefined()
    })
  )

  it.effect('says a run the listener was denied a runner for, from its queue', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      yield* files.setListener(JSON.stringify(listener(now / 1000 - 5, 'denied:workflow')))

      const ci = yield* present(yield* summary(layer))

      expect(ci.waiting[0]?.denial).toContain('runner denied: untrusted workflow run')
      expect(ci.running[0]?.denial).toBeUndefined()
    })
  )

  it.effect('asks GitHub nothing once the dashboard’s share of the budget is used', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      // No budget left: not even a third of it.
      yield* github.setBudget(0)

      const ci = yield* present(yield* summary(layer))

      expect(yield* github.calls).toEqual([])
      expect(ci.running).toEqual([])
      expect(ci.box.slots).toEqual({ used: 2, cap: 16 })
    })
  )

  it.effect("reads a run's workflow file once per commit: its name and stages shown", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup
      const path = '.github/workflows/verify.yml'
      const workflow = { name: 'verify', path, head_sha: 'c'.repeat(40) }
      const file = contentsPath('acme/web', path, workflow.head_sha)

      yield* seed(files, github)
      // The gate's run and the waiting PR run at the same commit; catalog's file not there.
      yield* github.setAnswer(runPath('acme/web', 1), { ...gateRun, ...workflow })
      yield* github.setAnswer(runPath('acme/web', 2), { ...waitingRun, ...workflow })
      yield* github.setAnswer(runPath('acme/catalog', 5), { ...catalogRun, ...workflow })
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
          [2, 'verify', stages],
          [5, 'verify', undefined]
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

  it.effect("learns a gate workflow's stages at main's tip, read again a minute later", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup
      const path = '.github/workflows/verify.yml'
      const verify = { repo: 'acme/web', path, ref: 'main' }
      const absent = { repo: 'acme/catalog', path, ref: 'main' }
      const tip = contentsPath(verify.repo, verify.path, verify.ref)
      const none = contentsPath(absent.repo, absent.path, absent.ref)

      yield* seed(files, github)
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

  it.effect('marks the latest finished box run failed, with its job and cause, read once', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)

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
      yield* github.setAnswer(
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

      const jobReads = (id: number) =>
        Effect.map(
          github.calls,
          calls => calls.filter(path => path === jobListPath('acme/web', id, 1)).length
        )

      yield* Effect.gen(function* () {
        const ci = yield* present(yield* read)

        expect(ci.failed).toBe(true)
        expect(ci.latestFailure).toEqual({
          repo: 'acme/web',
          id: 9,
          url: 'https://github.com/acme/web/actions/runs/9',
          event: 'pull_request',
          branch: 'feat/9',
          title: 'Agents list',
          at: now - 3 * minute,
          job: 'e2e (chromium)',
          step: 'Run e2e',
          test: 'e2e/runner.test.ts:42 › stops waiting when a navigation ends',
          message: 'expected 5054 to be less than 5000'
        })
        // Newest first, up to the latest box failure: run 8 (older) never asked.
        expect(yield* jobReads(8)).toBe(0)

        // A newer pass clears the mark; the failure stays the latest failure, not read again.
        yield* finishedFor(github, 'acme/web', [
          run(11, { status: 'completed', conclusion: 'success', updated_at: iso(now) }),
          failed
        ])
        yield* github.setAnswer(jobListPath('acme/web', 11, 1), jobs([job(111, 'static')]))
        yield* TestClock.adjust('2 minutes')

        const later = yield* present(yield* read)
        const calls = yield* github.calls

        expect(later.failed).toBe(false)
        expect(later.latestFailure?.id).toBe(9)
        // Once to know it ran on the box, once for its failing job: never again.
        expect(yield* jobReads(9)).toBe(2)
        expect(yield* jobReads(10)).toBe(1)
        expect(calls.filter(path => path === annotationsPath('acme/web', 92))).toHaveLength(1)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("reads a failure's job again a minute after a failed read, not every summary", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)

      const failed = run(9, {
        status: 'completed',
        conclusion: 'failure',
        updated_at: iso(now - 3 * minute)
      })

      yield* finishedFor(github, 'acme/web', [failed])

      const jobReads = Effect.map(github.calls, calls =>
        calls.filter(path => path === jobListPath('acme/web', 9, 1))
      )

      yield* Effect.gen(function* () {
        // Its jobs not answered: not known to be the box's yet.
        const first = yield* present(yield* read)

        expect(first.latestFailure).toBeUndefined()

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

        expect(yield* jobReads).toHaveLength(3)
        expect(later.latestFailure?.job).toBe('static')
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("keeps a failure's job when its annotations fail; a retry asks for those only", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
      yield* finishedFor(github, 'acme/web', [
        run(9, { status: 'completed', conclusion: 'failure', updated_at: iso(now - 3 * minute) })
      ])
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
        // Once to know it ran on the box, once for its failing job.
        expect(yield* reads(jobListPath('acme/web', 9, 1))).toBe(2)
        expect(yield* reads(annotationsPath('acme/web', 92))).toBe(2)
      }).pipe(Effect.provide(layer))
    })
  )

  it.effect("shows a tm.sh gate whose process is gone as stopped; its title, then GitHub's", () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)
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
      const { files, github, layer } = yield* setup

      yield* seed(files, github)

      const titled = yield* Effect.flatMap(BoxStatus, box =>
        box.summary((repo, pr) =>
          repo === 'acme/web' && pr === 821 ? 'From merge-queue' : undefined
        )
      ).pipe(Effect.provide(layer))

      expect((yield* present(titled)).running[0]?.title).toBe('From merge-queue')
    })
  )

  it.effect('serves the last summary at once, a fresh one computed behind it once past 10 s', () =>
    Effect.gen(function* () {
      const { files, github, layer } = yield* setup

      yield* seed(files, github)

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

        yield* seed(files, github)
        yield* finishedFor(github, 'acme/web', [
          run(9, { status: 'completed', conclusion: 'failure', updated_at: iso(now - minute) })
        ])
        yield* github.setAnswer(jobListPath('acme/web', 9, 1), jobs([job(91, 'static')]))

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
        expect(panel.box.full).toBeUndefined()
      })
  )
})
