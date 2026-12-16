import { describe, expect, it } from '@effect/vitest'
import { Result, Schema } from 'effect'
import { RepoName } from '../github/types.ts'
import {
  enqueue,
  finish,
  isWellFormed,
  moveAfter,
  moveFirst,
  QueueRefusal,
  remove,
  setLane,
  start
} from './order.ts'
import type { QueuedEntry, QueueLane, RepoQueue } from './order.ts'

const empty: RepoQueue = { repo: RepoName.make('acme/web'), running: null, waiting: [] }

const entry = (pr: number, lane: QueueLane = 'normal'): QueuedEntry => ({
  id: `e${pr}`,
  pr,
  lane,
  enqueuedAt: pr,
  boxPriority: null
})

const order = (queue: RepoQueue) => queue.waiting.map(waiting => waiting.pr)

/** `queue` after `steps`, each of which must be accepted. */
const after = (
  queue: RepoQueue,
  ...steps: ReadonlyArray<(current: RepoQueue) => Result.Result<RepoQueue, QueueRefusal>>
) =>
  steps.reduce(
    (current, step) =>
      Result.getOrElse(step(current), refusal => {
        throw new Error(`refused: ${JSON.stringify(refusal)}`)
      }),
    queue
  )

describe('the merge queue order', () => {
  it('is first in, first out, with urgent entries in their own lane at the front', () => {
    const queue = after(
      empty,
      q => enqueue(q, entry(1)),
      q => enqueue(q, entry(2)),
      q => enqueue(q, entry(3, 'urgent')),
      q => enqueue(q, entry(4)),
      q => enqueue(q, entry(5, 'urgent'))
    )

    expect(order(queue)).toEqual([3, 5, 1, 2, 4])
  })

  it('never interrupts the running entry: an urgent one waits behind it', () => {
    const running = start(
      after(
        empty,
        q => enqueue(q, entry(1)),
        q => enqueue(q, entry(2))
      )
    )

    const queue = after(running, q => enqueue(q, entry(3, 'urgent')))

    expect(queue.running?.pr).toBe(1)
    expect(order(queue)).toEqual([3, 2])
    expect(start(queue)).toBe(queue)
    expect(start(finish(queue, 'e1')).running?.pr).toBe(3)
  })

  it('moves an entry to the front of its lane, or behind another of the same lane', () => {
    const queue = after(
      empty,
      q => enqueue(q, entry(1)),
      q => enqueue(q, entry(2)),
      q => enqueue(q, entry(3)),
      q => enqueue(q, entry(9, 'urgent'))
    )

    expect(order(after(queue, q => moveFirst(q, 3)))).toEqual([9, 3, 1, 2])
    expect(order(after(queue, q => moveAfter(q, 1, 3)))).toEqual([9, 2, 3, 1])
    expect(order(after(queue, q => setLane(q, 2, 'urgent')))).toEqual([9, 2, 1, 3])
    expect(order(after(queue, q => setLane(q, 9, 'normal')))).toEqual([9, 1, 2, 3])
  })

  it('refuses a second entry for a PR, moving what does not wait, and a move across lanes', () => {
    const queue = start(
      after(
        empty,
        q => enqueue(q, entry(1)),
        q => enqueue(q, entry(2)),
        q => enqueue(q, entry(9, 'urgent'))
      )
    )

    expect(queue.running?.pr).toBe(9)
    expect(enqueue(queue, entry(9))).toEqual(Result.fail(QueueRefusal.AlreadyQueued({ pr: 9 })))
    expect(enqueue(queue, entry(2))).toEqual(Result.fail(QueueRefusal.AlreadyQueued({ pr: 2 })))
    expect(moveFirst(queue, 9)).toEqual(Result.fail(QueueRefusal.NotWaiting({ pr: 9 })))
    expect(moveAfter(queue, 2, 7)).toEqual(Result.fail(QueueRefusal.NotWaiting({ pr: 7 })))

    const lanes = after(queue, q => enqueue(q, entry(5, 'urgent')))

    expect(moveAfter(lanes, 2, 5)).toEqual(Result.fail(QueueRefusal.OtherLane({ pr: 2, after: 5 })))
  })

  // Few pull requests, so the steps meet the same entries often.
  const Pr = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))

  const Step = Schema.TaggedUnion({
    Enqueue: { pr: Pr, urgent: Schema.Boolean },
    First: { pr: Pr },
    After: { pr: Pr, after: Pr },
    Lane: { pr: Pr, urgent: Schema.Boolean },
    Start: {},
    Finish: {},
    Remove: { pr: Pr }
  })

  /**
   * The reference: the same queue as two plain lists and a running PR, each operation written the
   * obvious way. The queue under test must agree with it after every step, refusals included.
   */
  type Reference = {
    readonly running: number | null
    readonly urgent: ReadonlyArray<number>
    readonly normal: ReadonlyArray<number>
  }

  const queued = (model: Reference, pr: number) =>
    model.running === pr || model.urgent.includes(pr) || model.normal.includes(pr)

  const drop = (list: ReadonlyArray<number>, pr: number) => list.filter(each => each !== pr)

  const laneOf = (model: Reference, pr: number) =>
    model.urgent.includes(pr) ? 'urgent' : model.normal.includes(pr) ? 'normal' : undefined

  const reference = (model: Reference, step: typeof Step.Type): Reference =>
    Step.match(step, {
      Enqueue: ({ pr, urgent }) =>
        queued(model, pr)
          ? model
          : urgent
            ? { ...model, urgent: [...model.urgent, pr] }
            : { ...model, normal: [...model.normal, pr] },
      First: ({ pr }) => {
        const lane = laneOf(model, pr)

        return lane === undefined ? model : { ...model, [lane]: [pr, ...drop(model[lane], pr)] }
      },
      After: ({ pr, after: anchor }) => {
        const lane = laneOf(model, pr)

        if (lane === undefined || pr === anchor || laneOf(model, anchor) !== lane) return model

        const rest = drop(model[lane], pr)
        const at = rest.indexOf(anchor) + 1

        return { ...model, [lane]: [...rest.slice(0, at), pr, ...rest.slice(at)] }
      },
      Lane: ({ pr, urgent }) =>
        laneOf(model, pr) === undefined
          ? model
          : urgent
            ? { ...model, urgent: [...drop(model.urgent, pr), pr], normal: drop(model.normal, pr) }
            : { ...model, urgent: drop(model.urgent, pr), normal: [pr, ...drop(model.normal, pr)] },
      Start: () => {
        if (model.running !== null) return model

        const [first, ...rest] = model.urgent

        if (first !== undefined) return { ...model, running: first, urgent: rest }

        const [next, ...others] = model.normal

        return next === undefined ? model : { ...model, running: next, normal: others }
      },
      Finish: () => ({ ...model, running: null }),
      Remove: ({ pr }) => ({
        ...model,
        urgent: drop(model.urgent, pr),
        normal: drop(model.normal, pr)
      })
    })

  const apply = (queue: RepoQueue, step: typeof Step.Type) =>
    Step.match(step, {
      Enqueue: ({ pr, urgent }) =>
        Result.getOrElse(enqueue(queue, entry(pr, urgent ? 'urgent' : 'normal')), () => queue),
      First: ({ pr }) => Result.getOrElse(moveFirst(queue, pr), () => queue),
      After: ({ pr, after: anchor }) => Result.getOrElse(moveAfter(queue, pr, anchor), () => queue),
      Lane: ({ pr, urgent }) =>
        Result.getOrElse(setLane(queue, pr, urgent ? 'urgent' : 'normal'), () => queue),
      Start: () => start(queue),
      Finish: () => (queue.running === null ? queue : finish(queue, queue.running.id)),
      Remove: ({ pr }) => remove(queue, pr)
    })

  it.prop(
    'agrees with the plain-list reference after every step, and keeps its invariants',
    [Schema.Array(Step)],
    ([steps]) => {
      let queue = empty
      let model: Reference = { running: null, urgent: [], normal: [] }

      for (const step of steps) {
        queue = apply(queue, step)
        model = reference(model, step)

        const agrees =
          (queue.running?.pr ?? null) === model.running &&
          JSON.stringify(order(queue)) === JSON.stringify([...model.urgent, ...model.normal])

        if (!agrees || !isWellFormed(queue)) return false
      }

      return true
    },
    { arbitrary: { runs: 20_000 } }
  )
})
