import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import { failed } from '../gate/model.ts'
import { RepoName, Sha } from '../github/types.ts'
import { EntryState } from './entry.ts'
import type { Entry } from './entry.ts'
import type { QueueLane, RepoQueue } from './order.ts'
import { queued, restoreQueue } from './restore.ts'

const repo = RepoName.make('acme/web')

const entry = (pr: number, state: EntryState, lane: QueueLane = 'normal'): Entry => ({
  id: `web-${pr}`,
  request: {
    repo,
    pr,
    head: Sha.make('a'.repeat(40)),
    review: 'opus: passed',
    dry: false,
    ciChangesReviewed: false,
    watchDeploy: false
  },
  lane,
  boxPriority: null,
  enqueuedAt: pr,
  stage: 'queued',
  stageAt: pr,
  updatedAt: pr,
  facts: {},
  state,
  deploy: null
})

const waiting = EntryState.cases.Waiting.make({})

const running = (at: number) => EntryState.cases.Running.make({ startedAt: at })

const document = (running: Entry | null, ...waits: ReadonlyArray<Entry>): RepoQueue => ({
  repo,
  running: running === null ? null : queued(running),
  waiting: waits.map(queued)
})

const prs = (queue: RepoQueue) => queue.waiting.map(place => place.pr)

describe('restoreQueue', () => {
  it("keeps the document's order, the entries it lacks behind in the order they came", () => {
    const one = entry(1, waiting)
    const two = entry(2, waiting)
    const three = entry(3, waiting)
    const four = entry(4, waiting)

    const { queue, reset } = restoreQueue(repo, Option.some(document(null, three, one)), [
      four,
      two,
      one,
      three
    ])

    expect(prs(queue)).toEqual([3, 1, 2, 4])
    expect(queue.running).toBe(null)
    expect(reset).toEqual([])
  })

  it('runs the gating entry again, even one the document had not caught up with', () => {
    const gating = entry(1, running(5))
    const next = entry(2, waiting)

    // The entry was written gating, its queue (written after) still had it waiting.
    const { queue } = restoreQueue(repo, Option.some(document(null, gating, next)), [gating, next])

    expect(queue.running?.pr).toBe(1)
    expect(prs(queue)).toEqual([2])
  })

  it('drops what the document names but no entry holds: ended, cancelled or gone', () => {
    const done = entry(
      1,
      EntryState.cases.Ended.make({
        endedAt: 9,
        outcome: failed.make({ stage: 'gate', detail: 'red' })
      })
    )

    const stopped = entry(2, EntryState.cases.Cancelled.make({ endedAt: 9, detail: 'cancelled' }))
    const left = entry(3, waiting)

    const { queue } = restoreQueue(
      repo,
      Option.some(document(done, stopped, left, entry(4, waiting))),
      [done, stopped, left]
    )

    expect(queue.running).toBe(null)
    expect(prs(queue)).toEqual([3])
  })

  it('keeps one gating entry (the one the document names), the others back to waiting', () => {
    const named = entry(2, running(5))
    const other = entry(1, running(6))

    const { queue, reset } = restoreQueue(repo, Option.some(document(named)), [other, named])

    expect(queue.running?.pr).toBe(2)
    expect(prs(queue)).toEqual([1])
    expect(reset.map(each => [each.request.pr, each.state._tag])).toEqual([[1, 'Waiting']])
  })

  it("puts urgent entries first, by the entries' lanes", () => {
    const normal = entry(1, waiting)
    const urgent = entry(2, waiting, 'urgent')

    const { queue } = restoreQueue(repo, Option.none(), [normal, urgent])

    expect(prs(queue)).toEqual([2, 1])
  })
})
