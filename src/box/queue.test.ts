import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import type { CiRun } from '../api/box.ts'
import type { QueueItem } from '../api/queue.ts'
import { parseListenerQueue } from './listener.ts'
import {
  boxQueue,
  minterStateOf,
  gateFileOf,
  inMinterOrder,
  parseMinterQueue,
  queueMerges,
  unlistedGates
} from './queue.ts'
import type { MinterQueueFile, QueueMergeView } from './queue.ts'

// The minter's own files as box wrote them (2026-12-08, its admitted runs; two waiting added).
const fixture = (name: string) =>
  readFileSync(new URL(`./testing/${name}`, import.meta.url), 'utf8')

const parsed = parseMinterQueue({
  queue: Option.some(fixture('minter-queue.json')),
  checked: Option.some(fixture('minter-queue.checked'))
})

const file = Option.getOrThrow(parsed.file)

/** Ten seconds after the heartbeat. */
const now = 1_796_764_670_000

/** What the box summary read of the gate run of #813. */
const gate813: CiRun = {
  repo: 'acme/web',
  id: 48_161_925_457,
  url: 'https://github.com/acme/web/actions/runs/48161925457',
  event: 'gate',
  branch: 'gate/pr-813',
  pr: 813,
  title: 'verify',
  class: 'full',
  startedAt: Date.parse('2026-12-08T21:09:19Z'),
  runningSince: Date.parse('2026-12-08T21:09:40Z'),
  jobs: [{ name: 'static', state: 'running' }]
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
  merge(813, { state: 'gating', gateRun: 48_161_925_457, dispatchedAt: 1_796_764_500_000 }),
  merge(850),
  merge(847)
]

const queue = (
  given: { readonly file?: Option.Option<MinterQueueFile>; readonly at?: number } = {},
  list: ReadonlyArray<QueueMergeView> = merges
) =>
  Option.getOrThrow(
    boxQueue({
      file: given.file ?? parsed.file,
      heartbeat: parsed.heartbeat,
      now: given.at ?? now,
      runs: [gate813],
      merges: list
    })
  )

const placeOf = (item: QueueItem) =>
  item.kind === 'run'
    ? `${item.position} ${item.state} run ${item.id}`
    : `${item.position} ${item.state} #${item.pr}`

describe('boxQueue', () => {
  it("serves the minter's order as of its poll, its merges last when the oldest goes first", () => {
    const served = queue()

    expect(served.asOf).toBe(1_796_764_647_000)
    expect(served.minter).toBe('polling')
    expect(served.checkedAt).toBe(1_796_764_660_000)
    expect(served.waitingSlots).toBe(7)
    expect(served.order).toEqual([])
    expect(served.items.map(placeOf)).toEqual([
      '1 admitted run 48161925457',
      '2 admitted run 48162926113',
      '3 admitted run 48162935403',
      '4 waiting run 48163000001',
      '5 waiting run 48163000002',
      '6 waiting #850',
      '7 waiting #847'
    ])
  })

  it('carries what the summary read of a run, its entry, and the minter fields of the rest', () => {
    const [first, second] = queue().items

    expect(first).toEqual({
      kind: 'run',
      position: 1,
      state: 'admitted',
      repo: 'acme/web',
      id: 48_161_925_457,
      url: 'https://github.com/acme/web/actions/runs/48161925457',
      lane: 'full',
      class: 'release',
      event: 'gate',
      branch: 'gate/pr-813',
      pr: 813,
      title: 'PR 813',
      startedAt: Date.parse('2026-12-08T21:09:19Z'),
      runningSince: Date.parse('2026-12-08T21:09:40Z'),
      jobs: [{ name: 'static', state: 'running' }],
      entry: 'web-813'
    })
    expect(second).toEqual({
      kind: 'run',
      position: 2,
      state: 'admitted',
      repo: 'acme/web',
      id: 48_162_926_113,
      url: 'https://github.com/acme/web/actions/runs/48162926113',
      lane: 'light',
      class: 'other',
      event: 'pull_request',
      branch: 'fix/issue-851',
      startedAt: Date.parse('2026-12-08T21:14:34Z'),
      jobs: []
    })
  })

  it('says what a merge waits for: the gate before it in its repository, or its preparing', () => {
    const items = queue().items
    const waiting = items.find(item => item.kind === 'merge' && item.pr === 850)

    expect(waiting).toMatchObject({
      kind: 'merge',
      state: 'waiting',
      repo: 'acme/web',
      entry: 'web-850',
      title: 'PR 850',
      class: 'release',
      lane: 'full',
      detail: "waits for #813's gate in acme/web"
    })

    // As queueMerges lists them: the one holding the repository's queue first.
    const alone = queue({}, [merge(851, { state: 'preparing' }), merge(850)]).items

    expect(alone.filter(item => item.kind === 'merge')).toMatchObject([
      { pr: 851, state: 'preparing', detail: 'preparing its gate' },
      { pr: 850, detail: "waits for #851's gate in acme/web" }
    ])

    // Behind a merge past its gate (landing): no box run of it, but the one it waits for.
    const landing = queue({}, [merge(849, { state: 'past-gate', stage: 'landing' }), merge(850)])

    expect(landing.items.filter(item => item.kind === 'merge')).toMatchObject([
      { pr: 850, detail: 'waits for #849 (landing) in acme/web' }
    ])
    expect(queue({}, [merge(850)]).items.at(-1)).toMatchObject({
      detail: "next in acme/web's merge queue"
    })
  })

  it('keeps a class the minter adds later as it names it, ranked by the order', () => {
    const later = Option.some({
      ...file,
      order: ['urgent', 'release', 'batch', 'other'],
      waiting: file.waiting.map(run => ({ ...run, class: 'batch' }))
    })

    const served = queue({ file: later })

    expect(served.order).toEqual(['urgent', 'release', 'batch', 'other'])
    expect(served.items.filter(item => item.state === 'waiting').map(item => item.class)).toEqual([
      'release',
      'release',
      'batch',
      'batch'
    ])
  })

  it('places a merge after the waiting runs its class ranks at or above, classes on', () => {
    // As the minter would order them with classes: the release push first, then the PR's run.
    const ranked = Option.some({
      ...file,
      order: ['urgent', 'release', 'other'],
      waiting: [...file.waiting].toReversed()
    })

    expect(queue({ file: ranked }).items.map(placeOf).slice(3)).toEqual([
      '4 waiting run 48163000002',
      '5 waiting #850',
      '6 waiting #847',
      '7 waiting run 48163000001'
    ])
  })

  it('shows a gate run not listed yet as unseen, among the waiting, ahead of the merges', () => {
    const dispatched = merge(852, {
      state: 'gating',
      gateRun: 48_170_000_000,
      dispatchedAt: 1_796_764_655_000
    })

    // Dispatched 50 s before the poll (its dispatch recorded before it was sent, GitHub's lists
    // behind it): not seen yet either.
    const justBefore = merge(855, {
      repo: 'acme/app',
      state: 'gating',
      gateRun: 48_171_000_000,
      dispatchedAt: 1_796_764_597_000
    })

    // Dispatched long before the poll, admitted once, and not in it: it ended.
    const earlier = merge(853, {
      repo: 'acme/notes',
      state: 'gating',
      gateRun: 48_160_000_000,
      dispatchedAt: 1_796_764_000_000,
      admittedAt: 1_796_764_100_000
    })

    const items = queue({}, [dispatched, justBefore, earlier, merge(850)]).items

    expect(items.map(placeOf).slice(3)).toEqual([
      '4 waiting run 48163000001',
      '5 waiting run 48163000002',
      '6 unseen run 48170000000',
      '7 unseen run 48171000000',
      '8 waiting #850'
    ])
    expect(items[5]).toMatchObject({
      kind: 'run',
      class: 'release',
      event: 'gate',
      pr: 852,
      entry: 'web-852'
    })
  })

  it('shows a gate run never admitted, left out of the polls, unseen; stalled after 10 min', () => {
    // Dispatched 447 s before the poll, never admitted, left out of it: not seen (yet).
    const leftOut = merge(856, {
      state: 'gating',
      gateRun: 48_379_123_023,
      dispatchedAt: 1_796_764_200_000
    })

    /** Its state in the queue of a poll at `at` (unix s), the minter's heartbeat then `slots`. */
    const stateOf = (at: number, slots: number, list = [leftOut], since = 5) =>
      Option.getOrThrow(
        boxQueue({
          file: Option.some({ ...file, at }),
          heartbeat: Option.some({ at, waiting_slots: slots }),
          now: (at + since) * 1000,
          runs: [],
          merges: list
        })
      ).items.find(item => item.kind === 'run' && item.id === 48_379_123_023)?.state

    expect(stateOf(file.at, 7)).toBe('unseen')

    // Ten minutes after its dispatch, the minter polling (a slot free) and leaving it out: stalled.
    const later = 1_796_764_200 + 600

    expect(stateOf(later, 7)).toBe('stalled')
    // The box full (no slot waiting: no poll runs), or the minter stopped: only unseen.
    expect(stateOf(later, 0)).toBe('unseen')
    expect(stateOf(later, 7, [leftOut], 200)).toBe('unseen')
    // Admitted once: no longer listed, it ended; not shown.
    expect(stateOf(later, 7, [{ ...leftOut, admittedAt: 1_796_764_300_000 }])).toBeUndefined()
  })

  it("shows the listener's gate run admitted, never unseen or stalled, with its jobs", () => {
    const listener = parseListenerQueue(Option.some(fixture('listener-queue.json')))
    const at = 1_796_864_660
    const gateRun = 48_500_000_001

    const gating = merge(900, {
      state: 'gating',
      gateRun,
      dispatchedAt: (at - 1200) * 1000
    })

    // The minter never lists it (its jobs ask for web-gate), busy or polling, twenty minutes on.
    const served = (slots: number) =>
      Option.getOrThrow(
        boxQueue({
          file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
          heartbeat: Option.some({ at, waiting_slots: slots }),
          listener,
          now: (at + 5) * 1000,
          runs: [],
          merges: [gating]
        })
      ).items

    for (const slots of [0, 7]) {
      const items = served(slots)
      const item = items.find(each => each.kind === 'run' && each.id === gateRun)

      expect(item).toMatchObject({ state: 'admitted', class: 'release', entry: 'web-900' })
      expect(Option.isSome(listener)).toBe(true)
      expect(item?.kind === 'run' && item.jobs.map(job => job.state)).toEqual([
        'queued',
        'running',
        'running'
      ])
      // The listener's other runs: the normal one admitted, the waiting ones placed by class.
      expect(items.map(placeOf)).toEqual([
        `1 admitted run ${gateRun}`,
        '2 admitted run 48500000003',
        '3 waiting run 48500000002',
        '4 waiting run 48500000004'
      ])
    }
  })

  it('leaves a stopped listener’s runs out: its gate unseen, then stalled by the listener', () => {
    const at = 1_796_864_660
    const gateRun = 48_500_000_001

    // The listener killed: its last queue says the gate's jobs run, but it is two minutes old.
    const stopped = Option.map(
      parseListenerQueue(Option.some(fixture('listener-queue.json'))),
      found => ({ ...found, at: at - 120 })
    )

    const gating = (dispatchedAgo: number) =>
      merge(902, {
        state: 'gating',
        gateRun,
        dispatchedAt: (at - dispatchedAgo) * 1000,
        pool: 'listener'
      })

    const served = (dispatchedAgo: number) =>
      Option.getOrThrow(
        boxQueue({
          file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
          heartbeat: Option.some({ at, waiting_slots: 0 }),
          listener: stopped,
          now: (at + 5) * 1000,
          runs: [],
          merges: [gating(dispatchedAgo)]
        })
      )

    const early = served(120)

    expect(early.listener).toEqual({ state: 'stopped', at: (at - 120) * 1000 })
    expect(early.items.map(placeOf)).toEqual([`1 unseen run ${gateRun}`])
    expect(served(700).items.map(placeOf)).toEqual([`1 stalled run ${gateRun}`])
    expect(
      unlistedGates({
        file: Option.none(),
        heartbeat: Option.none(),
        listener: stopped,
        now: (at + 5) * 1000,
        merges: [gating(700)]
      }).map(each => each.cause.by)
    ).toEqual(['listener'])
  })

  it('stalls a gate of a repository the listener left out, whatever the minter does', () => {
    const at = 1_796_864_660
    const gateRun = 48_500_000_077
    const why = 'scale set notes-gate: not found (404)'

    // The listener runs (its queue fresh) and left notes out: not in its `repos`, in `skipped`.
    const leaving = Option.map(
      parseListenerQueue(Option.some(fixture('listener-queue.json'))),
      found => ({ ...found, at, repos: ['acme/web'], skipped: [{ repo: 'acme/notes', why }] })
    )

    const gating = (dispatchedAgo: number) =>
      merge(905, {
        repo: 'acme/notes',
        entry: 'notes-905',
        state: 'gating',
        gateRun,
        dispatchedAt: (at - dispatchedAgo) * 1000,
        pool: 'listener'
      })

    for (const slots of [0, 2]) {
      const gates = (dispatchedAgo: number) =>
        unlistedGates({
          file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
          heartbeat: Option.some({ at, waiting_slots: slots }),
          listener: leaving,
          now: (at + 5) * 1000,
          merges: [gating(dispatchedAgo)]
        })

      // The minter busy (no poll) or polling: unseen, then stalled on the listener, with why.
      expect(gates(120).map(each => each.state)).toEqual(['unseen'])
      expect(gates(700).map(each => [each.state, each.cause])).toEqual([
        ['stalled', { by: 'listener', leftOut: { repo: 'acme/notes', why } }]
      ])
    }

    const shown = Option.getOrThrow(
      boxQueue({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: 0 }),
        listener: leaving,
        now: (at + 5) * 1000,
        runs: [],
        merges: [gating(700)]
      })
    )

    expect(shown.listener).toEqual({
      state: 'running',
      at: at * 1000,
      skipped: [{ repo: 'acme/notes', why }]
    })
    expect(shown.items.map(placeOf).filter(place => place.includes('stalled'))).toEqual([
      expect.stringMatching(new RegExp(`stalled run ${gateRun}$`))
    ])
  })

  it('tells a minter with no slots, and stalls a gate on its labels for it at 10 min', () => {
    const at = 1_796_864_660
    const gateRun = 48_500_000_088

    // Step 4d's split: the minter's heartbeat fresh, every slot the listener's.
    expect(
      minterStateOf(Option.some({ at, waiting_slots: 0 }), (at + 5) * 1000, Option.some(0))
    ).toBe('no-slots')
    expect(
      minterStateOf(Option.some({ at, waiting_slots: 2 }), (at + 5) * 1000, Option.some(6))
    ).toBe('polling')
    // Stopped is stopped, slots or none.
    expect(
      minterStateOf(Option.some({ at, waiting_slots: 0 }), (at + 300) * 1000, Option.some(0))
    ).toBe('stopped')

    const gates = (pool: 'minter' | 'listener' | undefined, dispatchedAgo: number) =>
      unlistedGates({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: 0 }),
        minterSlots: Option.some(0),
        now: (at + 5) * 1000,
        merges: [
          merge(906, {
            repo: 'acme/notes',
            entry: 'notes-906',
            state: 'gating',
            gateRun,
            dispatchedAt: (at - dispatchedAgo) * 1000,
            pool
          })
        ]
      }).map(each => [each.state, each.cause.by])

    // Its jobs on the minter's labels (BOX_POOL not set): nothing serves them. Unseen, then at
    // 10 min stalled, its cause the minter's having no slots, though no poll runs.
    expect(gates('minter', 120)).toEqual([['unseen', 'minter-no-slots']])
    expect(gates('minter', 700)).toEqual([['stalled', 'minter-no-slots']])
    // Its jobs not read yet: the minter's rule (no poll runs: only unseen).
    expect(gates(undefined, 700)).toEqual([['unseen', 'minter']])

    const shown = Option.getOrThrow(
      boxQueue({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: 0 }),
        minterSlots: Option.some(0),
        now: (at + 5) * 1000,
        runs: [],
        merges: []
      })
    )

    expect(shown.minter).toBe('no-slots')
  })

  it('judges a gate run by its jobs’ labels: the minter’s, whatever the listener’s repos', () => {
    const at = 1_796_864_660

    const running = (listenerAt: number) =>
      Option.map(parseListenerQueue(Option.some(fixture('listener-queue.json'))), found => ({
        ...found,
        at: listenerAt,
        repos: ['acme/web', 'acme/notes']
      }))

    // Step 4's window: the listener serves notes (in its `repos`) but notes's `BOX_POOL` has not
    // flipped, so its gate run's jobs ask for the minter's labels (or the gate has not read them
    // yet): the minter's rule, never the listener's stall.
    const gates = (given: {
      readonly pool: 'minter' | undefined
      readonly slots: number
      readonly listenerAt: number
    }) =>
      unlistedGates({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: given.slots }),
        listener: running(given.listenerAt),
        now: (at + 5) * 1000,
        merges: [
          merge(903, {
            repo: 'acme/notes',
            entry: 'notes-903',
            state: 'gating',
            gateRun: 48_500_000_077,
            dispatchedAt: (at - 700) * 1000,
            pool: given.pool
          })
        ]
      }).map(each => [each.state, each.cause.by])

    for (const pool of ['minter', undefined] as const) {
      // The minter busy (no poll): only unseen, though the listener runs, or stopped, or its file
      // is a leftover two hours old.
      for (const listenerAt of [at, at - 120, at - 2 * 3600]) {
        expect(gates({ pool, slots: 0, listenerAt })).toEqual([['unseen', 'minter']])
      }

      // The minter polling with a slot free and leaving it out: its stall.
      expect(gates({ pool, slots: 2, listenerAt: at })).toEqual([['stalled', 'minter']])
    }
  })

  it('stalls a listener repository’s gate run neither lists while the listener runs', () => {
    const listener = parseListenerQueue(Option.some(fixture('listener-queue.json')))
    const at = 1_796_864_660

    const gating = merge(901, {
      state: 'gating',
      gateRun: 48_500_000_099,
      dispatchedAt: (at - 700) * 1000,
      pool: 'listener'
    })

    const gates = (given: { readonly slots: number; readonly listenerAt: number }) =>
      unlistedGates({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: given.slots }),
        listener: Option.map(listener, found => ({ ...found, at: given.listenerAt })),
        now: (at + 5) * 1000,
        merges: [gating]
      }).map(each => each.state)

    // The minter busy (no poll), the listener running: a run on its sets would be assigned in
    // seconds, so eleven minutes without it is a stall.
    expect(gates({ slots: 0, listenerAt: at })).toEqual(['stalled'])
    // The listener stopped (its queue a minute old and more): its last queue counts for nothing,
    // and the gate stalls all the same (the cause: the listener), the minter busy or not.
    expect(gates({ slots: 0, listenerAt: at - 120 })).toEqual(['stalled'])
    // A run on the minter's labels: the minter's rule alone.
    expect(
      unlistedGates({
        file: Option.some({ ...file, at, admitted: [], waiting: [], skipped: [] }),
        heartbeat: Option.some({ at, waiting_slots: 0 }),
        listener,
        now: (at + 5) * 1000,
        merges: [{ ...gating, repo: 'acme/notes', pool: 'minter' }]
      }).map(each => each.state)
    ).toEqual(['unseen'])
  })

  it('tells the minter polling, busy (no slot waiting: no poll runs) or stopped (2 min)', () => {
    const busy = boxQueue({
      ...parsed,
      heartbeat: Option.some({ at: 1_796_764_660, waiting_slots: 0 }),
      now,
      runs: [],
      merges: []
    })

    expect(Option.map(busy, served => served.minter)).toEqual(Option.some('busy'))
    // A long pass (a poll and its mints) is not a stop.
    expect(queue({ at: now + 60_000 }).minter).toBe('polling')
    expect(queue({ at: now + 121_000 }).minter).toBe('stopped')

    const noBeat = boxQueue({ ...parsed, heartbeat: Option.none(), now, runs: [], merges: [] })

    expect(Option.map(noBeat, served => served.minter)).toEqual(Option.some('stopped'))
  })

  it('is none without either file; with an unreadable queue.json, its merges only', () => {
    expect(
      boxQueue({ file: Option.none(), heartbeat: Option.none(), now, runs: [], merges })
    ).toEqual(Option.none())

    const unreadable = parseMinterQueue({
      queue: Option.some('{"version": 2}'),
      checked: Option.some(fixture('minter-queue.checked'))
    })

    expect(unreadable.file).toEqual(Option.none())

    const served = Option.getOrThrow(boxQueue({ ...unreadable, now, runs: [], merges }))

    expect(served.asOf).toBeUndefined()
    expect(served.items.map(placeOf)).toEqual([
      '1 unseen run 48161925457',
      '2 waiting #850',
      '3 waiting #847'
    ])
  })
})

describe('inMinterOrder', () => {
  const run = (id: number, startedAt: number): CiRun => ({ ...gate813, id, startedAt })

  it("orders the summary's waiting runs as the minter does; those it does not list after", () => {
    const waiting = [run(48_163_000_001, 1), run(48_163_000_002, 2), run(7, 0)]
    const reversed = { ...file, waiting: [...file.waiting].toReversed() }

    expect(inMinterOrder(waiting, Option.some(reversed)).map(each => each.id)).toEqual([
      48_163_000_002, 48_163_000_001, 7
    ])
    expect(inMinterOrder(waiting, Option.none())).toBe(waiting)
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
