import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import type { CiRun } from '../api/box.ts'
import type { QueueItem } from '../api/queue.ts'
import { parseListenerQueue } from './listener.ts'
import type { ListenerQueueFile } from './listener.ts'
import { boxQueue, gateFileOf, queueMerges, stallAfter, unlistedGates } from './queue.ts'
import type { QueueMergeView } from './queue.ts'

// The listener's queue as box wrote it (2026-12-10): web's gate run 48500000001 admitted (a job
// starting, two running), its normal run 48500000003 admitted, run 48500000002 waiting for the
// normal budget (and a placeholder), the light run 48500000004 waiting for a slot.
const fixture = (name: string) =>
  readFileSync(new URL(`./testing/${name}`, import.meta.url), 'utf8')

const written = Option.getOrThrow(parseListenerQueue(Option.some(fixture('listener-queue.json'))))

/** Its last write, unix s. */
const at = written.at

/** Five seconds after its last write. */
const now = (at + 5) * 1000

/** The listener's queue written at `when` (unix s), with `overrides`. */
const listening = (when = at, overrides: Partial<ListenerQueueFile> = {}) =>
  Option.some<ListenerQueueFile>({ ...written, at: when, ...overrides })

const gateRun = 48_500_000_001

/** What the box summary read of the gate run of #813. */
const gate813: CiRun = {
  repo: 'acme/web',
  id: gateRun,
  url: `https://github.com/acme/web/actions/runs/${gateRun}`,
  event: 'gate',
  branch: 'gate/pr-813',
  pr: 813,
  title: 'verify',
  class: 'full',
  startedAt: Date.parse('2026-12-10T08:59:30Z'),
  runningSince: Date.parse('2026-12-10T09:00:10Z'),
  jobs: [{ name: 'static', state: 'running' }],
  status: 'in_progress',
  workflow: 'verify'
}

const merge = (pr: number, overrides: Partial<QueueMergeView> = {}): QueueMergeView => ({
  entry: `web-${pr}`,
  repo: 'acme/web',
  pr,
  title: `PR ${pr}`,
  queuedAt: pr,
  state: 'waiting',
  stage: 'queued',
  gateRun: undefined,
  dispatchedAt: undefined,
  class: 'release',
  history: undefined,
  ...overrides
})

// #813 gating (its run admitted), #850 and #847 waiting behind it, in that order (#847 queued
// first, then moved behind #850).
const merges = [
  merge(813, { state: 'gating', gateRun, dispatchedAt: (at - 120) * 1000, pool: 'listener' }),
  merge(850),
  merge(847)
]

const queue = (
  given: {
    readonly listener?: Option.Option<ListenerQueueFile>
    readonly now?: number
    readonly runs?: ReadonlyArray<CiRun>
  } = {},
  list: ReadonlyArray<QueueMergeView> = merges
) =>
  Option.getOrThrow(
    boxQueue({
      listener: given.listener ?? listening(),
      now: given.now ?? now,
      runs: given.runs ?? [gate813],
      merges: list
    })
  )

const placeOf = (item: QueueItem) =>
  item.kind === 'run'
    ? `${item.position} ${item.state} run ${item.id}`
    : `${item.position} ${item.state} #${item.pr}`

describe('boxQueue', () => {
  it("serves the listener's runs, admitted then waiting, its merges placed by class", () => {
    const served = queue()

    expect(served.listener).toEqual({ state: 'running', at: at * 1000 })
    // A merge's gate run will be a release run: ahead of the waiting other runs, as the listener
    // serves its gate class first.
    expect(served.items.map(placeOf)).toEqual([
      `1 admitted run ${gateRun}`,
      '2 admitted run 48500000003',
      '3 waiting #850',
      '4 waiting #847',
      '5 waiting run 48500000002',
      '6 waiting run 48500000004'
    ])
  })

  it("carries what the summary read of a run, its entry, and the listener's jobs", () => {
    const [first, second] = queue().items

    expect(first).toEqual({
      kind: 'run',
      position: 1,
      state: 'admitted',
      repo: 'acme/web',
      id: gateRun,
      url: `https://github.com/acme/web/actions/runs/${gateRun}`,
      lane: 'full',
      class: 'release',
      event: 'gate',
      branch: 'gate/pr-813',
      pr: 813,
      title: 'PR 813',
      startedAt: Date.parse('2026-12-10T08:59:30Z'),
      runningSince: Date.parse('2026-12-10T09:00:10Z'),
      jobs: [
        { name: 'e2e (chromium)', state: 'queued' },
        { name: 'static', state: 'running' },
        { name: 'unit (all)', state: 'running' }
      ],
      status: 'in_progress',
      workflow: 'verify',
      entry: 'web-813'
    })
    // A run the summary has not read yet: its URL and the listener's fields only.
    expect(second).toEqual({
      kind: 'run',
      position: 2,
      state: 'admitted',
      repo: 'acme/web',
      id: 48_500_000_003,
      url: 'https://github.com/acme/web/actions/runs/48500000003',
      lane: 'full',
      class: 'other',
      event: 'other',
      branch: '',
      jobs: [
        { name: 'static', state: 'running' },
        { name: 'test', state: 'running' },
        { name: 'unit (all)', state: 'running' }
      ]
    })
  })

  it('says what a merge waits for: the gate before it in its repository, or its preparing', () => {
    const items = queue({}, [
      merge(813, { state: 'past-gate', stage: 'landing', gateRun: 1 }),
      merge(850),
      merge(851, { repo: 'acme/catalog', state: 'preparing', stage: 'preparing' }),
      merge(852, { repo: 'acme/notes' })
    ]).items

    expect(items.flatMap(item => (item.kind === 'merge' ? [item.detail] : []))).toEqual([
      'waits for #813 (landing) in acme/web',
      'preparing its gate',
      "next in acme/notes's merge queue"
    ])
    expect(queue().items.find(item => item.kind === 'merge')).toMatchObject({
      pr: 850,
      detail: "waits for #813's gate in acme/web",
      lane: 'full'
    })
  })

  it('places an urgent merge ahead of the release merges and the other runs, by class', () => {
    const items = queue({}, [...merges, merge(857, { class: 'urgent' })]).items

    expect(items.map(placeOf)).toEqual([
      `1 admitted run ${gateRun}`,
      '2 admitted run 48500000003',
      '3 waiting #857',
      '4 waiting #850',
      '5 waiting #847',
      '6 waiting run 48500000002',
      '7 waiting run 48500000004'
    ])
  })

  it('shows a gate run not listed yet as unseen, among the waiting, ahead of the merges', () => {
    const items = queue({}, [
      merge(860, { state: 'gating', gateRun: 48_600_000_000, dispatchedAt: (at - 30) * 1000 }),
      merge(861)
    ]).items

    expect(items.map(placeOf)).toEqual([
      `1 admitted run ${gateRun}`,
      '2 admitted run 48500000003',
      '3 unseen run 48600000000',
      '4 waiting #861',
      '5 waiting run 48500000002',
      '6 waiting run 48500000004'
    ])
    expect(items[2]).toMatchObject({
      event: 'gate',
      branch: 'gate/pr-860',
      pr: 860,
      title: 'PR 860',
      class: 'release',
      entry: 'web-860'
    })
  })

  it('shows a gate run never admitted unseen, then stalled 10 min after its dispatch', () => {
    const state = (dispatchedAt: number, pool: Partial<QueueMergeView> = { pool: 'listener' }) =>
      queue({}, [
        merge(860, { state: 'gating', gateRun: 48_600_000_000, dispatchedAt, ...pool })
      ]).items.find(item => item.kind === 'run' && item.id === 48_600_000_000)?.state

    expect(state(at * 1000 - stallAfter + 1000)).toBe('unseen')
    expect(state(at * 1000 - stallAfter)).toBe('stalled')
    // Its machine jobs not read yet, or all on GitHub's runners (no pool): unseen however long.
    expect(state(at * 1000 - 3 * stallAfter, {})).toBe('unseen')
  })

  it('drops a gate run admitted once and no longer listed: it ended', () => {
    const items = queue({}, [
      merge(860, {
        state: 'gating',
        gateRun: 48_600_000_000,
        dispatchedAt: (at - 600) * 1000,
        admittedAt: (at - 500) * 1000
      })
    ]).items

    expect(items.some(item => item.kind === 'run' && item.id === 48_600_000_000)).toBe(false)
  })

  it('leaves a stopped listener’s runs out: its gate unseen, then stalled', () => {
    // Killed: its last queue says the gate's jobs run, but it is two minutes old.
    const stopped = listening(at - 120)
    const served = queue({ listener: stopped })

    expect(served.listener).toEqual({ state: 'stopped', at: (at - 120) * 1000 })
    expect(served.items.map(placeOf)).toEqual([
      `1 unseen run ${gateRun}`,
      '2 waiting #850',
      '3 waiting #847'
    ])
    expect(
      queue({ listener: stopped, now: (at - 120) * 1000 + stallAfter + 1000 }).items[0]
    ).toMatchObject({ state: 'stalled', id: gateRun })
  })

  it('tells the repositories the running listener left out, a stopped one’s not', () => {
    const why = 'scale set app-gate: not found (404 Not Found)'
    const leaving = (when: number) => listening(when, { skipped: [{ repo: 'acme/app', why }] })

    expect(queue({ listener: leaving(at) }).listener).toEqual({
      state: 'running',
      at: at * 1000,
      skipped: [{ repo: 'acme/app', why }]
    })
    expect(queue({ listener: leaving(at - 120) }).listener).toEqual({
      state: 'stopped',
      at: (at - 120) * 1000
    })
  })

  it('is none where the listener never wrote its queue', () => {
    expect(
      boxQueue({ listener: Option.none(), now, runs: [gate813], merges: [merge(850)] })
    ).toEqual(Option.none())
  })
})

describe('unlistedGates', () => {
  const stalledBy = (listener: Option.Option<ListenerQueueFile>, gate: QueueMergeView) =>
    unlistedGates({ listener, now, merges: [gate] }).map(each => ({
      state: each.state,
      cause: each.cause
    }))

  const old = (overrides: Partial<QueueMergeView> = {}) =>
    merge(870, {
      state: 'gating',
      gateRun: 48_700_000_000,
      dispatchedAt: now - stallAfter - 5000,
      pool: 'listener',
      ...overrides
    })

  it('says why a gate run stalls: unassigned, listener stopped, repository left out', () => {
    expect(stalledBy(listening(), old())).toEqual([
      { state: 'stalled', cause: { by: 'unassigned', repo: 'acme/web', served: true } }
    ])
    // Not one of its repositories (its queue's `repos`): not served at all; no `repos` (an older
    // listener): taken as served.
    expect(stalledBy(listening(at, { repos: ['acme/catalog'] }), old())).toEqual([
      { state: 'stalled', cause: { by: 'unassigned', repo: 'acme/web', served: false } }
    ])

    const { repos: _, ...older } = written

    expect(stalledBy(Option.some({ ...older, at }), old())).toEqual([
      { state: 'stalled', cause: { by: 'unassigned', repo: 'acme/web', served: true } }
    ])
    expect(stalledBy(listening(at - 120), old())).toEqual([
      { state: 'stalled', cause: { by: 'listener-stopped' } }
    ])
    expect(
      stalledBy(listening(at, { skipped: [{ repo: 'acme/web', why: 'gone' }] }), old())
    ).toEqual([{ state: 'stalled', cause: { by: 'left-out', repo: 'acme/web', why: 'gone' } }])
  })

  it('stalls a gate run stored with the retired minter’s pool as any other', () => {
    expect(stalledBy(listening(at - 120), old({ pool: 'minter' }))).toEqual([
      { state: 'stalled', cause: { by: 'listener-stopped' } }
    ])
  })

  it('never stalls a gate run whose machine jobs it has not read (all hosted, or none yet)', () => {
    for (const listener of [listening(), listening(at - 120)]) {
      expect(stalledBy(listener, old({ pool: undefined }))).toEqual([
        { state: 'unseen', cause: expect.anything() }
      ])
    }
  })

  it('leaves out a listed gate run, and one not gating', () => {
    expect(stalledBy(listening(), old({ gateRun }))).toEqual([])
    expect(stalledBy(listening(), old({ state: 'past-gate' }))).toEqual([])
  })
})

describe('queueMerges', () => {
  const entry = (
    pr: number,
    stage: string,
    facts = {},
    dry = false,
    lane: 'urgent' | 'normal' = 'normal'
  ) => ({
    id: `web-${pr}`,
    request: { repo: 'acme/web', pr, dry },
    lane,
    enqueuedAt: pr,
    stage,
    facts: { title: `PR ${pr}`, ...facts }
  })

  const entries = new Map(
    [
      entry(1, 'gate', { gateRun: 101, dispatchedAt: 5 }),
      entry(2, 'queued'),
      entry(3, 'queued', {}, true),
      entry(4, 'landing', { gateRun: 104 }),
      entry(5, 'preparing'),
      entry(6, 'gate'),
      entry(7, 'queued', {}, false, 'urgent'),
      entry(8, 'gate', { mode: 'shared', gateRun: 108, dispatchedAt: 5 })
    ].map(each => [each.id, each])
  )

  it('shows the gating or preparing merge and the waiting; no dry gate, none past its run', () => {
    const view = (running: string | undefined, waiting: ReadonlyArray<string>) =>
      queueMerges({ queues: [{ repo: 'acme/web', running, waiting }], entries }).map(
        each => `${each.pr} ${each.state}`
      )

    expect(view('web-1', ['web-2', 'web-3'])).toEqual(['1 gating', '2 waiting'])
    expect(view('web-4', ['web-2'])).toEqual(['4 past-gate', '2 waiting'])
    expect(view('web-5', [])).toEqual(['5 preparing'])
    // In its gate stage, dispatching: no run yet.
    expect(view('web-6', [])).toEqual(['6 preparing'])
    expect(view('web-8', [])).toEqual([])
  })

  it("names a repository's gate workflow at main: its last gate's, else verify.yml", () => {
    const view = { queues: [], entries }

    expect(gateFileOf(view, 'acme/web')).toEqual({
      repo: 'acme/web',
      path: '.github/workflows/verify.yml',
      ref: 'main'
    })

    // A gate from before its base was recorded: its workflow at the default base.
    const older = entry(8, 'gate', { gateWorkflow: 'gate.yml' })

    expect(
      gateFileOf({ queues: [], entries: new Map([...entries, [older.id, older]]) }, 'acme/web')
    ).toMatchObject({ path: '.github/workflows/gate.yml', ref: 'main' })

    // The latest gate's workflow on its own base.
    const latest = entry(9, 'gate', { gateWorkflow: 'ship.yml', gateBase: 'trunk' })

    expect(
      gateFileOf(
        { queues: [], entries: new Map([...entries, [older.id, older], [latest.id, latest]]) },
        'acme/web'
      )
    ).toEqual({ repo: 'acme/web', path: '.github/workflows/ship.yml', ref: 'trunk' })
  })

  it('places an urgent merge with no run yet as urgent, a normal one as release', () => {
    const classes = queueMerges({
      queues: [{ repo: 'acme/web', running: undefined, waiting: ['web-7', 'web-2'] }],
      entries
    }).map(each => `${each.pr} ${each.class}`)

    expect(classes).toEqual(['7 urgent', '2 release'])
  })
})
