import { Option, Result } from 'effect'
import type { RepoName } from '../github/types.ts'
import { EntryState } from './entry.ts'
import type { Entry } from './entry.ts'
import { enqueue } from './order.ts'
import type { QueuedEntry, RepoQueue } from './order.ts'

/** A queue with nothing in it. */
export const emptyQueue = (repo: RepoName): RepoQueue => ({ repo, running: null, waiting: [] })

/** An entry's place in its queue. */
export const queued = (entry: Entry): QueuedEntry => ({
  id: entry.id,
  pr: entry.request.pr,
  lane: entry.lane,
  enqueuedAt: entry.enqueuedAt,
  boxPriority: entry.boxPriority
})

/** A restored queue, and the entries put back to waiting (to be written). */
export type RestoredQueue = { readonly queue: RepoQueue; readonly reset: ReadonlyArray<Entry> }

/**
 * A repository's queue as a restart finds it, from its entries (each written before its queue, so
 * an entry's state is what holds): the entry that was gating runs again (the one the queue
 * document names, else the first to start; any other gating entry goes back to waiting, in
 * `reset`), and the waiting entries keep the document's order, those it lacks behind them in the
 * order they came. Lanes are the entries': urgent ones first.
 */
export const restoreQueue = (
  repo: RepoName,
  document: Option.Option<RepoQueue>,
  entries: ReadonlyArray<Entry>
): RestoredQueue => {
  const gating = entries
    .filter(entry => EntryState.guards.Running(entry.state))
    .toSorted((left, right) => left.enqueuedAt - right.enqueuedAt)

  const named = Option.flatMapNullishOr(document, queue => queue.running?.id)
  const running = gating.find(entry => Option.contains(named, entry.id)) ?? gating[0]

  const reset = gating.flatMap(entry =>
    entry === running ? [] : [{ ...entry, state: EntryState.cases.Waiting.make({}) }]
  )

  const waiting = [...entries.filter(entry => EntryState.guards.Waiting(entry.state)), ...reset]

  const order: ReadonlyArray<string> = Option.match(document, {
    onNone: () => [],
    onSome: queue => queue.waiting.map(each => each.id)
  })

  const rank = (entry: Entry) => {
    const at = order.indexOf(entry.id)

    return at === -1 ? order.length : at
  }

  const sorted = waiting.toSorted(
    (left, right) => rank(left) - rank(right) || left.enqueuedAt - right.enqueuedAt
  )

  const queue = sorted.reduce(
    (built, entry) => Result.getOrElse(enqueue(built, queued(entry)), () => built),
    { ...emptyQueue(repo), running: running === undefined ? null : queued(running) }
  )

  return { queue, reset }
}
