import { Clock, Duration, Effect, Layer, Ref, Schedule } from 'effect'
import { EntryState } from '../queue/entry.ts'
import { MergeQueues } from '../queue/queues.ts'
import { entriesView, queueMerges, unlistedGates } from './queue.ts'
import type { StallCause } from './queue.ts'
import { BoxStatus } from './summary.ts'

/**
 * The stall watch: once a minute, each gate run the box queue would show `stalled`
 * (`unlistedGates`: never admitted `stallAfter` past its dispatch, and the listener has not listed
 * it) is said once, loudly: a warning in the service's log, and a line in its entry's log and
 * history (`merge-queue wait` and `log` show it, Panel's Merges popover the history), naming why
 * and what to do.
 *
 * Never re-dispatched by itself: a stall has a cause on the box or at GitHub (the listener
 * stopped, a repository it left out, jobs GitHub has not queued, labels nothing serves), which a
 * second dispatch would most likely meet too, at the cost of a full run and a cancel that must
 * take first. The owner or the orchestrator decides: cancel the entry and queue it again.
 */

/** A listener's error as a stall line quotes it: at most this many characters. */
const whyWidth = 240

const shortened = (why: string) =>
  why.length <= whyWidth ? why : `${why.slice(0, whyWidth - 1).trimEnd()}…`

/** What the watch says of a stalled gate run (`minutes` since its dispatch), by its cause. */
export const stallLine = (run: number, entry: string, minutes: number, cause: StallCause) => {
  const lead = `gate run ${run} STALLED: not admitted ${minutes} min after its dispatch`

  switch (cause.by) {
    case 'unserved':
      return [
        `${lead}: its jobs ask for the retired minter's labels, which nothing serves: make the`,
        "repository's workflows ask for its scale sets (BOX_POOL=listener), then merge-queue",
        `cancel ${entry} and queue it again (its jobs' labels are fixed)`
      ].join(' ')
    case 'left-out':
      return [
        `${lead}: the listener left ${cause.repo} out: ${shortened(cause.why)} (journalctl --user`,
        '-u box-listener); its runs wait queued on GitHub and start once its scale sets are ready'
      ].join(' ')
    case 'listener-stopped':
      return [
        `${lead}, and the listener is not running (its queue.json is stale): journalctl --user -u`,
        'box-listener; its runs wait queued on GitHub and start once it runs again'
      ].join(' ')
    case 'unassigned':
      return [
        `${lead}: the listener runs but was never offered its jobs (not queued on GitHub, or`,
        'asking for labels no scale set serves): check the run on GitHub, then merge-queue cancel',
        `${entry} and queue it again`
      ].join(' ')
  }
}

/** How often the watch looks. */
export const stallEvery = Duration.minutes(1)

/** One look: the stalled gate runs not said yet, each said; answers the ones it said. */
export const checkStalls = (said: Ref.Ref<ReadonlySet<string>>) =>
  Effect.gen(function* () {
    const queues = yield* MergeQueues
    const box = yield* BoxStatus
    const now = yield* Clock.currentTimeMillis
    const listener = yield* box.listenerQueue
    const state = yield* queues.state
    const merges = queueMerges(entriesView(state))

    const stalled = unlistedGates({ listener, now, merges }).filter(
      each => each.state === 'stalled'
    )

    const known = yield* Ref.get(said)
    const fresh = stalled.filter(each => !known.has(`${each.merge.entry}#${each.run}`))

    for (const { merge, run, cause } of fresh) {
      const minutes = Math.floor((now - (merge.dispatchedAt ?? now)) / 60_000)
      const line = stallLine(run, merge.entry, minutes, cause)

      yield* Effect.logWarning(`${merge.entry}: ${line}`)
      yield* queues.note(merge.entry, line)
    }

    // Said once per entry and run for as long as that run is its entry's gate run: a listener that
    // stops and runs again (the stall comes and goes) says nothing again. An entry that ended, or
    // that dispatched another run, is forgotten.
    const gating = (key: string) => {
      const [entry, run] = key.split('#')
      const found = entry === undefined ? undefined : state.entries.get(entry)

      return (
        found !== undefined &&
        EntryState.guards.Running(found.state) &&
        String(found.facts.gateRun) === run
      )
    }

    yield* Ref.set(
      said,
      new Set([...known, ...fresh.map(each => `${each.merge.entry}#${each.run}`)].filter(gating))
    )

    return fresh.map(each => each.run)
  })

/** The watch, in the layer's scope; a look that fails is logged, the next one a minute later. */
export const stallWatchLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const said = yield* Ref.make<ReadonlySet<string>>(new Set())

    yield* checkStalls(said).pipe(
      Effect.catch(error => Effect.logError(`stall watch: ${error.message}`)),
      Effect.repeat(Schedule.spaced(stallEvery)),
      Effect.forkScoped
    )
  })
)
