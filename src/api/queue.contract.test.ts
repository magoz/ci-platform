import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { boxQueue, parseMinterQueue } from '../box/queue.ts'
import type { QueueMergeView } from '../box/queue.ts'
import { BoxQueue } from './queue.ts'
import { readStatus, StatusWire } from './testing/panel-wire.ts'

/**
 * The contract of `GET /api/status`'s `queue` (`src/api/testing/queue.contract.json`): what this
 * service serves for the minter's own files (`src/box/testing/minter-queue.*`), the listener's
 * (`src/box/testing/listener-queue.json`) and three merges,
 * encoded. A client (Panel) decodes the same file with its copy of the schema; a change here that
 * fails this test is a change of the wire, its fixture written again
 * (`MERGE_QUEUE_WRITE_FIXTURE=1`) and its clients told.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const contractPath = new URL('./testing/queue.contract.json', import.meta.url)

const merge = (pr: number, overrides: Partial<QueueMergeView> = {}): QueueMergeView => ({
  entry: `web-${pr}-mxf6abcd`,
  repo: 'acme/web',
  pr,
  title: `PR ${pr}'s title`,
  queuedAt: 1_796_764_000_000 + pr,
  state: 'waiting',
  stage: 'queued',
  gateRun: undefined,
  dispatchedAt: undefined,
  class: 'release',
  history: undefined,
  ...overrides
})

// The listener's queue (web's runs on its sets), written ten seconds before: running; it left app
// out (its sets cannot be made).
const leftOutWhy = 'scale set app-gate: not found (404 Not Found)'

const listenerQueue = JSON.stringify({
  ...JSON.parse(read('../box/testing/listener-queue.json')),
  at: 1_796_764_660,
  skipped: [{ repo: 'acme/app', why: leftOutWhy }]
})

const served = boxQueue({
  ...parseMinterQueue({
    queue: Option.some(read('../box/testing/minter-queue.json')),
    checked: Option.some(read('../box/testing/minter-queue.checked')),
    listener: Option.some(listenerQueue)
  }),
  now: 1_796_764_670_000,
  // The gate's admitted run as the box summary read it: its jobs, its workflow and stages; a pull
  // request's admitted run that completed (the minter's admission not yet let go of it).
  runs: [
    {
      repo: 'acme/web',
      id: 48_162_926_113,
      url: 'https://github.com/acme/web/actions/runs/48162926113',
      event: 'pull_request',
      branch: 'fix/issue-851',
      pr: 851,
      title: 'Fix issue 851',
      class: 'light',
      startedAt: 1_796_764_474_000,
      jobs: [{ name: 'fast-static', state: 'success' }],
      status: 'completed',
      conclusion: 'success',
      workflow: 'fast'
    },
    {
      repo: 'acme/web',
      id: 48_161_925_457,
      url: 'https://github.com/acme/web/actions/runs/48161925457',
      event: 'gate',
      branch: 'gate/pr-813',
      pr: 813,
      title: 'verify',
      class: 'full',
      startedAt: 1_796_764_159_000,
      runningSince: 1_796_764_200_000,
      jobs: [
        { name: 'static', state: 'success' },
        { name: 'unit (1/3)', state: 'running' }
      ],
      status: 'in_progress',
      workflow: 'verify',
      stages: [
        { job: 'static', name: 'static' },
        { job: 'unit', name: 'unit (…)', needs: ['static'] },
        { job: 'test', name: 'test', needs: ['static', 'unit'] }
      ]
    }
  ],
  merges: [
    merge(813, {
      state: 'gating',
      gateRun: 48_161_925_457,
      dispatchedAt: 1_796_764_500_000,
      history: [
        {
          at: 1_796_764_000_813,
          what: 'queued (normal) again after failed at gate: run gone (404)'
        },
        { at: 1_796_764_100_000, what: 'its turn: gating' },
        { at: 1_796_764_500_000, what: 'gate run 48161925457' }
      ]
    }),
    // What its gate will run: web's verify.yml at main's tip.
    merge(850, {
      stages: [
        { job: 'static', name: 'static' },
        { job: 'test', name: 'test', needs: ['static'] }
      ]
    }),
    merge(857, {
      class: 'urgent',
      history: [{ at: 1_796_764_000_857, what: 'queued (urgent)' }]
    }),
    // A gate run the polling minter has left out 13 min after its dispatch, never admitted.
    merge(861, {
      state: 'gating',
      gateRun: 48_150_000_000,
      dispatchedAt: 1_796_763_867_000,
      repo: 'acme/catalog',
      entry: 'catalog-861-mxf6abcd'
    }),
    merge(854, {
      state: 'gating',
      gateRun: 48_170_000_000,
      dispatchedAt: 1_796_764_655_000,
      repo: 'acme/notes',
      entry: 'notes-854-mxf6abcd'
    }),
    // A gate run of the repository the listener left out, 11 min after its dispatch: stalled.
    merge(862, {
      state: 'gating',
      gateRun: 48_180_000_000,
      dispatchedAt: 1_796_764_000_000,
      repo: 'acme/app',
      entry: 'app-862-mxf6abcd',
      pool: 'listener'
    })
  ]
})

const json = Schema.fromJsonString(BoxQueue)

describe('the queue contract', () => {
  it.effect('is what the service serves for the fixture, and decodes', () =>
    Effect.gen(function* () {
      const queue = Option.getOrThrow(served)
      const encoded = yield* Schema.encodeEffect(json)(queue)
      const text = `${JSON.stringify(JSON.parse(encoded), null, 2)}\n`

      if (process.env.MERGE_QUEUE_WRITE_FIXTURE === '1') writeFileSync(contractPath, text)

      // As JSON, not as text: the formatter lays the fixture out its own way.
      expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(contractPath, 'utf8')))
      // A run carries GitHub's word on it: a completed one its conclusion.
      expect(
        queue.items.find(item => item.kind === 'run' && item.id === 48_162_926_113)
      ).toMatchObject({ status: 'completed', conclusion: 'success' })
      expect(yield* Schema.decodeUnknownEffect(json)(text)).toEqual(queue)

      // Panel reads every item of it (its wire.ts).
      const panel = readStatus(
        yield* Schema.decodeUnknownEffect(StatusWire)({
          version: '1',
          updatedAt: 0,
          queues: [],
          queue: JSON.parse(text)
        })
      )

      expect(panel.unreadable).toBe(0)
      expect(panel.queue?.items).toHaveLength(queue.items.length)

      // Its lenient extras read, not dropped as absent: a run's status and conclusion, a gate
      // run's workflow, stages and history, a merge's stages and history.
      const items = panel.queue?.items ?? []
      const gate = items.find(item => item.kind === 'run' && item.id === 48_161_925_457)
      const done = items.find(item => item.kind === 'run' && item.id === 48_162_926_113)
      const next = items.find(item => item.kind === 'merge' && item.pr === 850)
      const urgent = items.find(item => item.kind === 'merge' && item.pr === 857)
      const stuck = items.find(item => item.kind === 'run' && item.id === 48_150_000_000)

      expect(gate).toMatchObject({
        status: 'in_progress',
        workflow: 'verify',
        stages: { length: 3 },
        history: { length: 3 }
      })
      expect(gate?.kind === 'run' ? gate.conclusion : 'not a run').toBeUndefined()
      expect(done).toMatchObject({ status: 'completed', conclusion: 'success', workflow: 'fast' })
      expect(next).toMatchObject({
        stages: [{ job: 'static' }, { job: 'test', needs: ['static'] }]
      })
      expect(urgent?.history).toEqual([{ at: 1_796_764_000_857, what: 'queued (urgent)' }])
      // A stalled gate run reaches Panel, its state as the service says it.
      expect(stuck).toMatchObject({ state: 'stalled', entry: 'catalog-861-mxf6abcd' })
      // The listener's state, the repositories it left out, and its runs (admitted and waiting)
      // among the minter's.
      expect(JSON.parse(text).listener).toEqual({
        state: 'running',
        at: 1_796_764_660_000,
        skipped: [{ repo: 'acme/app', why: leftOutWhy }]
      })
      // Read by Panel, `skipped` too, not dropped as absent (both are lenient there).
      expect(panel.queue?.listener).toEqual({
        state: 'running',
        at: 1_796_764_660_000,
        skipped: [{ repo: 'acme/app', why: leftOutWhy }]
      })
      // The left-out repository's gate run reaches Panel stalled.
      expect(items.find(item => item.kind === 'run' && item.id === 48_180_000_000)).toMatchObject({
        state: 'stalled',
        entry: 'app-862-mxf6abcd'
      })
      expect(items.find(item => item.kind === 'run' && item.id === 48_500_000_001)).toMatchObject({
        state: 'admitted',
        lane: 'full'
      })
    })
  )

  it.effect('a minter with no slots and the listener’s budgets: Panel still reads them', () =>
    Effect.gen(function* () {
      const queue = Option.getOrThrow(served)

      const box = {
        slots: { used: 7, cap: 16 },
        full: { used: 0, cap: 1 },
        light: { used: 0, cap: 1 },
        minterSlots: 0,
        listener: {
          heavy: { used: 5, cap: 11 },
          reserve: 6,
          light: { used: 2, cap: 3 },
          tail: { used: 0, cap: 2 }
        }
      }

      const panel = readStatus(
        yield* Schema.decodeUnknownEffect(StatusWire)({
          version: '1',
          updatedAt: 0,
          queues: [],
          box: { box },
          queue: { ...JSON.parse(yield* Schema.encodeEffect(json)(queue)), minter: 'no-slots' }
        })
      )

      // The new state is a string Panel puts into its own words; the listener's budgets it reads
      // (lenient there: not dropped as absent), `minterSlots` it leaves out.
      expect(panel.queue?.minter).toBe('no-slots')
      expect(panel.unreadable).toBe(0)
      expect(panel.box?.box).toEqual({
        slots: box.slots,
        full: box.full,
        light: box.light,
        listener: box.listener
      })
    })
  )
})
