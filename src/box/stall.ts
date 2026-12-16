import { Clock, Duration, Effect, Layer, Ref, Schedule } from 'effect'
import { EntryState } from '../queue/entry.ts'
import { MergeQueues } from '../queue/queues.ts'
import { entriesView, queueMerges, unlistedGates } from './queue.ts'
import type { StallCause } from './queue.ts'
import { BoxStatus } from './summary.ts'

/**
 * The stall watch: once a minute, each gate run the box queue would show `stalled`
 * (`unlistedGates`: never admitted `stallAfter` past its dispatch while the minter polls with a
 * slot free, and its queue leaves the run out) is said once, loudly: a warning in the service's
 * log, and a line in its entry's log and history (`merge-queue wait` and `log` show it, Panel's
 * Merges popover the history), naming what to do.
 *
 * Never re-dispatched by itself. The minter reads every gate run `merge-queue` hints by id (the
 * hints, `src/box/hints.ts`), so GitHub's lists leaving a run out (web run 48379123023,
 * 2026-12-09) no longer stalls one; a stall then has another cause (the minter not reading its
 * hints, runners that cannot register, GitHub not queuing the jobs), which a second dispatch
 * would most likely meet too, at the cost of a full run and a cancel that must take first (a
 * gate's run is force-cancelled and read back). The owner or the orchestrator decides: cancel the
 * entry and queue it again.
 */

/** A listener's error as a stall line quotes it: at most this many characters. */
const whyWidth = 240

const shortened = (why: string) =>
  why.length <= whyWidth ? why : `${why.slice(0, whyWidth - 1).trimEnd()}…`

/**
 * What the watch says of a stalled gate run (`minutes` since its dispatch): for the minter, its run
 * left out (cancel and queue again); for the listener, that it left the run's repository out (why,
 * its error), or that it is not running: its runs wait, the gate with them, until its sets serve
 * them (nothing to cancel).
 */
export const stallLine = (
  run: number,
  entry: string,
  minutes: number,
  cause: StallCause = { by: 'minter' }
) =>
  cause.by === 'minter-no-slots'
    ? [
        `gate run ${run} STALLED: not admitted ${minutes} min after its dispatch: its jobs ask for`,
        "the minter's labels and the minter has no slots (every slot is the listener's): set the",
        `repository's BOX_POOL to listener, then merge-queue cancel ${entry} and queue it again`,
        "(its jobs' labels are fixed); or roll the box's split back"
      ].join(' ')
    : cause.by === 'listener' && cause.leftOut !== undefined
      ? [
          `gate run ${run} STALLED: not admitted ${minutes} min after its dispatch: the listener`,
          `left ${cause.leftOut.repo} out: ${shortened(cause.leftOut.why)} (journalctl --user -u`,
          'box-listener); its runs wait queued on GitHub and start once its scale sets are ready'
        ].join(' ')
      : cause.by === 'listener'
        ? [
            `gate run ${run} STALLED: not admitted ${minutes} min after its dispatch, and the`,
            'listener is not running (its queue.json is stale): journalctl --user -u box-listener;',
            'its runs wait queued on GitHub and start once it runs again'
          ].join(' ')
        : [
            `gate run ${run} STALLED: not admitted ${minutes} min after its dispatch while the`,
            'minter polls with a slot free, and left out of its queue (GitHub’s run lists omit it;',
            `does the minter read its hint?): merge-queue cancel ${entry}, then queue it again`
          ].join(' ')

/** How often the watch looks. */
export const stallEvery = Duration.minutes(1)

/** One look: the stalled gate runs not said yet, each said; answers the ones it said. */
export const checkStalls = (said: Ref.Ref<ReadonlySet<string>>) =>
  Effect.gen(function* () {
    const queues = yield* MergeQueues
    const box = yield* BoxStatus
    const now = yield* Clock.currentTimeMillis
    const minter = yield* box.minterQueue
    const state = yield* queues.state
    const merges = queueMerges(entriesView(state))

    const stalled = unlistedGates({ ...minter, now, merges }).filter(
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

    // Said once per entry and run for as long as that run is its entry's gate run: a minter that
    // turns busy and back (the stall comes and goes) says nothing again. An entry that ended, or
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
