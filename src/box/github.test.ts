import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import {
  eventOf,
  failureCause,
  jobClass,
  jobState,
  listenerSets,
  parseAnnotations,
  parseRunList,
  prOf,
  runClass,
  runningSince,
  runUrl
} from './github.ts'
import type { BoxJob, BoxRun } from './github.ts'

// Moved from Panel (`src/lib/data/panel/ci-github.test.ts`), the answers given as JSON values.

const labels = listenerSets(['acme/web'])

const job = (fields: Partial<BoxJob>): BoxJob => ({
  id: 1,
  name: 'static',
  status: 'queued',
  conclusion: null,
  labels: ['web-gate'],
  started_at: null,
  completed_at: null,
  ...fields
})

const run = (fields: Partial<BoxRun>): BoxRun => ({
  id: 1,
  display_title: 'verify',
  event: 'pull_request',
  status: 'queued',
  conclusion: null,
  head_branch: 'feat/x',
  run_attempt: 1,
  run_started_at: '2026-12-08T09:00:00Z',
  updated_at: '2026-12-08T09:00:00Z',
  html_url: 'https://github.com/acme/web/actions/runs/1',
  ...fields
})

describe('jobs', () => {
  it('chips: waiting, running, and how it ended', () => {
    expect(jobState(job({ status: 'waiting' }))).toBe('queued')
    expect(jobState(job({ status: 'in_progress' }))).toBe('running')
    expect(jobState(job({ status: 'completed', conclusion: 'success' }))).toBe('success')
    expect(jobState(job({ status: 'completed', conclusion: 'timed_out' }))).toBe('failure')
    expect(jobState(job({ status: 'completed', conclusion: 'cancelled' }))).toBe('cancelled')
    expect(jobState(job({ status: 'completed', conclusion: 'skipped' }))).toBe('skipped')
  })

  it("a run's lane by its jobs' sets; GitHub's runners and the retired minter's are none", () => {
    expect(runClass([job({ labels: ['ubuntu-latest'] }), job({})], labels)).toBe('full')
    expect(runClass([job({ labels: ['web-tail'] })], labels)).toBe('full')
    expect(runClass([job({ labels: ['web-light'] })], labels)).toBe('light')
    expect(runClass([job({ labels: ['ubuntu-latest'] })], labels)).toBeUndefined()
    expect(jobClass(job({ labels: ['self-hosted', 'box'] }), labels)).toBeUndefined()
    expect(jobClass(job({ labels: ['catalog-gate'] }), labels)).toBeUndefined()
  })

  it('runs since its first job on the box started (GitHub says year 1 for none)', () => {
    expect(
      runningSince(
        [
          job({ status: 'in_progress', started_at: '2026-12-08T09:05:00Z' }),
          job({ status: 'completed', started_at: '2026-12-08T09:03:00Z' }),
          job({
            labels: ['ubuntu-latest'],
            status: 'completed',
            started_at: '2026-12-08T09:01:00Z'
          }),
          job({ status: 'queued', started_at: '0001-01-01T00:00:00Z' })
        ],
        labels
      )
    ).toBe(Date.UTC(2026, 11, 8, 9, 3))
    expect(runningSince([job({})], labels)).toBeUndefined()
  })
})

describe('runs', () => {
  it('the merge gate is its own event, its PR from its branch', () => {
    const gate = run({ event: 'workflow_dispatch', head_branch: 'gate/pr-820' })

    expect(eventOf(gate)).toBe('gate')
    expect(prOf(gate)).toBe(820)
    expect(eventOf(run({ event: 'workflow_dispatch', head_branch: 'main' }))).toBe('dispatch')
    expect(eventOf(run({ event: 'push' }))).toBe('push')
    expect(eventOf(run({ event: 'schedule' }))).toBe('other')
    expect(prOf(run({ pull_requests: [{ number: 7 }] }))).toBe(7)
    expect(prOf(run({}))).toBeUndefined()
  })
})

describe('decoding', () => {
  it('keeps the runs it can read when one of a list is not', () => {
    const good = run({ id: 4 })
    const listed = parseRunList({ workflow_runs: [good, { id: 'x' }] })

    expect(listed).toEqual(Option.some([good]))
    expect(Option.isNone(parseRunList({ total_count: 0 }))).toBe(true)
    expect(Option.isNone(parseRunList('{'))).toBe(true)
  })

  it('reads annotations without a path or message', () => {
    expect(
      parseAnnotations([
        { path: null, start_line: null, annotation_level: 'failure', message: null }
      ]).pipe(Option.map(list => failureCause(list)))
    ).toEqual(Option.some(undefined))
  })

  it('links only to github.com', () => {
    expect(runUrl('acme/web', run({ id: 5 }))).toBe('https://github.com/acme/web/actions/runs/1')
    expect(runUrl('acme/web', { id: 5, html_url: 'https://evil.example/x' })).toBe(
      'https://github.com/acme/web/actions/runs/5'
    )
  })
})

describe('failureCause', () => {
  it("a reporter's first failure, not the runner's exit code line", () => {
    expect(
      failureCause([
        {
          path: '.github',
          start_line: 1,
          annotation_level: 'failure',
          message: 'Process completed with exit code 1.'
        },
        {
          path: 'src/a.test.ts',
          start_line: 3,
          annotation_level: 'warning',
          message: 'slow'
        },
        {
          path: 'src/b.test.ts',
          start_line: 9,
          annotation_level: 'failure',
          message: '\nAssertionError: expected 1 to be 2\n  at b.test.ts:9',
          title: null
        }
      ])
    ).toEqual({ test: 'src/b.test.ts:9', message: 'AssertionError: expected 1 to be 2' })
    expect(
      failureCause([
        {
          path: '.github',
          start_line: 1,
          annotation_level: 'failure',
          message: 'The job exceeded the maximum execution time',
          title: 'e2e'
        }
      ])
    ).toEqual({ test: 'e2e', message: 'The job exceeded the maximum execution time' })
    expect(
      failureCause([
        {
          path: 'platform/a.test.ts',
          start_line: 12,
          annotation_level: 'failure',
          message: 'AssertionError: expected 1 to be 2',
          title: '[unit] platform/a.test.ts > schedules > runs a nightly cron'
        }
      ])
    ).toEqual({
      test: 'platform/a.test.ts:12 › schedules > runs a nightly cron',
      message: 'AssertionError: expected 1 to be 2'
    })
    expect(failureCause([])).toBeUndefined()
  })
})
