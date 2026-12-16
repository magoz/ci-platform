import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { Status } from '../api/status.ts'
import { readStatus, StatusWire } from '../api/testing/panel-wire.ts'
import { BoxQueue } from '../api/queue.ts'
import { failed, merged, refused, Verification } from '../gate/model.ts'
import type { GateOutcome, GateStage } from '../gate/model.ts'
import { RepoName, Sha } from '../github/types.ts'
import { DeployWatch, EntryState } from '../queue/entry.ts'
import type { Entry } from '../queue/entry.ts'
import { queued } from '../queue/restore.ts'
import type { QueuesState } from '../queue/queues.ts'
import { endedShownFor, viewEntry, viewQueues } from './status.ts'

const repo = RepoName.make('acme/web')

const now = 10_000_000

const sha = (digit: string) => Sha.make(digit.repeat(40))

const entry = (pr: number, state: EntryState, overrides: Partial<Entry> = {}): Entry => ({
  id: `web-${pr}`,
  request: {
    repo,
    pr,
    head: sha('a'),
    review: 'opus: passed',
    dry: false,
    ciChangesReviewed: false,
    watchDeploy: false
  },
  lane: 'normal',
  boxPriority: null,
  enqueuedAt: now - 1000 * pr,
  stage: 'done',
  stageAt: now - 100 * pr,
  updatedAt: now - 10 * pr,
  facts: { title: `PR ${pr}`, gateRun: 100 + pr },
  state,
  deploy: null,
  ...overrides
})

const endedWith = (outcome: GateOutcome, at = now - 50) =>
  EntryState.cases.Ended.make({ endedAt: at, outcome })

const landed = (verification: Verification = Verification.cases.Verified.make({})) =>
  merged.make({ sha: sha('5'), gateRun: 7, verification })

const watched = (conclusion: string, smoke: string) =>
  DeployWatch.cases.Watched.make({
    endedAt: now - 5,
    outcome: {
      run: 500,
      conclusion,
      smoke,
      detail: `deploy-production ${conclusion}, smoke ${smoke}`
    }
  })

const at = (stage: GateStage) => ({ stage })

// Waiting for the base's other required checks (catalog's districts-release): its own stage,
// and the checks' states, which Panel reads as a gate in progress (its own words for the stage).
const gating = entry(1, EntryState.cases.Running.make({ startedAt: now - 900 }), {
  ...at('required'),
  facts: {
    title: 'PR 1',
    gateRun: 101,
    requiredChecks: [{ name: 'districts-release', integrationId: 15368, state: 'pending' }]
  }
})

const second = entry(2, EntryState.cases.Waiting.make({}), {
  stage: 'queued',
  facts: {},
  history: [{ at: now - 50, what: 'queued (normal) again after failed at gate: x' }]
})

const third = entry(3, EntryState.cases.Waiting.make({}), { stage: 'queued', facts: {} })

const deploying = entry(4, endedWith(landed(), now - 2 * endedShownFor), {
  deploy: DeployWatch.cases.Watching.make({ since: now - 40, run: 501 })
})

const deployed = entry(5, endedWith(landed()), { deploy: watched('success', 'success') })

const brokenDeploy = entry(6, endedWith(landed()), { deploy: watched('success', 'failure') })

const mismatch = entry(
  7,
  endedWith(landed(Verification.cases.TreeMismatch.make({ landed: sha('1'), gated: sha('2') })))
)

const red = entry(8, endedWith(failed.make({ stage: 'checks', detail: 'gate run 9 failure' })))

const moved = entry(9, endedWith(refused.make({ reason: 'HEAD_MOVED', detail: '#9 moved' })))

const stopped = entry(
  10,
  EntryState.cases.Cancelled.make({ endedAt: now - 20, detail: 'cancelled' }),
  {
    stage: 'queued'
  }
)

const old = entry(11, endedWith(landed(), now - 2 * endedShownFor), {
  updatedAt: now - 2 * endedShownFor
})

const all = [
  gating,
  second,
  third,
  deploying,
  deployed,
  brokenDeploy,
  mismatch,
  red,
  moved,
  stopped,
  old
]

const state: QueuesState = {
  queues: new Map([
    [repo, { repo, running: queued(gating), waiting: [queued(third), queued(second)] }]
  ]),
  entries: new Map(all.map(each => [each.id, each])),
  lastLines: new Map([[gating.id, 'gate run 101 admitted after 2m']])
}

const [queue] = viewQueues(state, now)

const byPr = (pr: number) => queue?.entries.find(each => each.pr === pr)

describe('viewEntry', () => {
  it('shows the base’s other required checks and their states, while it waits for them', () => {
    const waiting = entry(14, EntryState.cases.Running.make({ startedAt: now - 500 }), {
      stage: 'required',
      facts: {
        title: 'PR 14',
        requiredChecks: [
          {
            name: 'districts-release',
            integrationId: 15368,
            state: 'pending',
            detail: 'in_progress'
          }
        ]
      }
    })

    expect(viewEntry(waiting, Option.none(), undefined)).toMatchObject({
      stage: 'gate',
      gateStage: 'required',
      requiredChecks: [{ name: 'districts-release', state: 'pending', detail: 'in_progress' }]
    })
    // None required: no key.
    expect(viewEntry(entry(15, waiting.state), Option.none(), undefined)).not.toHaveProperty(
      'requiredChecks'
    )
  })

  it('says the gated tree landed on another base, naming the parent and the base', () => {
    const otherBase = entry(
      12,
      endedWith(landed(Verification.cases.BaseMismatch.make({ landed: sha('3'), gated: sha('4') })))
    )

    const rootCommit = entry(
      13,
      endedWith(landed(Verification.cases.BaseMismatch.make({ landed: null, gated: sha('4') })))
    )

    expect(viewEntry(otherBase, Option.none(), undefined)).toMatchObject({
      stage: 'merged',
      outcome: 'passed',
      detail: `LANDED ON ANOTHER BASE: the squash's parent ${sha('3')} is not the gated ${sha('4')}`
    })
    expect(viewEntry(rootCommit, Option.none(), undefined).detail).toBe(
      `LANDED ON ANOTHER BASE: the squash's parent (none) is not the gated ${sha('4')}`
    )
  })
})

describe('viewQueues', () => {
  it('lists the gating, the waiting in order, the deploys watched, then the last hour', () => {
    expect(queue?.entries.map(each => each.pr)).toEqual([1, 3, 2, 4, 5, 6, 7, 8, 9, 10])
    expect(byPr(3)?.position).toBe(1)
    expect(byPr(2)?.position).toBe(2)
  })

  it('shows one row per PR: its live entry over its dry ones, its newest over older ones', () => {
    // #3 waits; it also has a dry gate that passed and a live entry that failed, both this hour.
    const dryOf3 = entry(3, endedWith(failed.make({ stage: 'gate', detail: 'x' }), now - 20), {
      id: 'web-3-dry',
      request: { ...third.request, dry: true }
    })

    const failedOf3 = entry(3, endedWith(failed.make({ stage: 'checks', detail: '404' })), {
      id: 'web-3-failed'
    })

    // #12: only ended ones, a dry one newer than the live one: the live one shows.
    const live12 = entry(12, endedWith(landed(), now - 300), {
      id: 'web-12-live',
      updatedAt: now - 300
    })

    const dry12 = entry(12, endedWith(failed.make({ stage: 'gate', detail: 'x' }), now - 5), {
      id: 'web-12-dry',
      updatedAt: now - 5,
      request: { ...third.request, pr: 12, dry: true }
    })

    const [view] = viewQueues(
      {
        ...state,
        entries: new Map([...all, dryOf3, failedOf3, live12, dry12].map(each => [each.id, each]))
      },
      now
    )

    const rows = view?.entries ?? []

    expect(rows.filter(row => row.pr === 3).map(row => row.id)).toEqual([third.id])
    expect(rows.filter(row => row.pr === 12).map(row => row.id)).toEqual(['web-12-live'])
    expect(new Set(rows.map(row => row.pr)).size).toBe(rows.length)
  })

  it("gives each entry Panel's stage and outcome, and says what failed", () => {
    const seen = queue?.entries.map(each => [each.pr, each.stage, each.outcome, each.detail])

    expect(seen).toEqual([
      [1, 'gate', 'active', 'gate run 101 admitted after 2m'],
      [3, 'waiting', 'active', undefined],
      [2, 'waiting', 'active', undefined],
      [4, 'deploy', 'active', undefined],
      [5, 'smoke', 'passed', 'deploy: deploy-production success, smoke success'],
      [6, 'deploy', 'failed', 'deploy: deploy-production success, smoke failure'],
      [
        7,
        'merged',
        'passed',
        `TREE MISMATCH: the squash's tree ${sha('1')} is not the gated ${sha('2')}`
      ],
      [8, 'gate', 'failed', 'gate run 9 failure'],
      [9, 'gate', 'failed', 'HEAD_MOVED: #9 moved'],
      [10, 'waiting', 'stopped', 'cancelled']
    ])
  })

  it("carries the runs, the title, and merge-queue's own fields", () => {
    expect(byPr(4)).toMatchObject({
      deployRun: 501,
      gateRun: 104,
      title: 'PR 4',
      state: 'ended',
      source: 'merge-queue'
    })
    expect(byPr(1)).toMatchObject({
      gateStage: 'required',
      requiredChecks: [{ name: 'districts-release', state: 'pending' }],
      state: 'running',
      lane: 'normal',
      head: sha('a')
    })
    expect(byPr(8)?.result).toEqual(failed.make({ stage: 'checks', detail: 'gate run 9 failure' }))
  })

  it.effect('is what Panel reads (its wire.ts), encoded as the API sends it: every part', () =>
    Effect.gen(function* () {
      // The queue as the contract has it (`src/api/testing/queue.contract.json`).
      const queue = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BoxQueue))(
        readFileSync(new URL('../api/testing/queue.contract.json', import.meta.url), 'utf8')
      )

      const failure = {
        repo: 'acme/web',
        id: 9,
        url: 'https://github.com/acme/web/actions/runs/9',
        event: 'pull_request' as const,
        branch: 'feat/x',
        pr: 12,
        title: 'Kit',
        at: now,
        job: 'unit (1/3)'
      }

      const status: Status = {
        version: '0.0.0+test',
        updatedAt: now,
        github: { used: 3, budget: 1500 },
        queues: viewQueues(state, now),
        box: {
          at: now,
          running: [],
          waiting: [],
          failed: true,
          latestFailure: failure,
          box: {
            slots: { used: 2, cap: 16 },
            full: { used: 1, cap: 2 },
            light: { used: 0, cap: 1 }
          },
          stranded: []
        },
        queue
      }

      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Status))(status)
      const wire = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StatusWire))(json)
      const panel = readStatus(wire)

      // An optional field with nothing to say is left out: Panel's schema refuses a null.
      expect(json).not.toContain('null')
      // Nothing Panel could not read: an entry carrying `requiredChecks` (waiting in `required`)
      // among them.
      expect(json).toContain('"requiredChecks":[{"name":"districts-release","state":"pending"}]')
      expect(json).toContain('"gateStage":"required"')
      expect(panel.unreadable).toBe(0)
      expect(panel.queues.map(each => [each.repo, each.entries.length])).toEqual(
        status.queues.map(each => [each.repo, each.entries.length])
      )
      expect(panel.queues[0]?.entries.map(each => [each.pr, each.stage, each.outcome])[0]).toEqual([
        1,
        'gate',
        'active'
      ])
      // Its required checks read, not dropped as absent (Panel reads them leniently).
      expect(
        panel.queues[0]?.entries.find(each => each.source === 'merge-queue' && each.pr === 1)
      ).toMatchObject({
        gateStage: 'required',
        requiredChecks: [{ name: 'districts-release', state: 'pending' }]
      })
      expect(panel.box?.latestFailure?.job).toBe('unit (1/3)')
      // An entry's history read, not dropped as absent (Panel reads it leniently).
      expect(
        panel.queues[0]?.entries.find(each => each.source === 'merge-queue' && each.pr === 2)
      ).toMatchObject({ history: [{ what: 'queued (normal) again after failed at gate: x' }] })
      expect(panel.queue?.items.map(item => item.position)).toEqual(
        queue.items.map(item => item.position)
      )
    })
  )
})
