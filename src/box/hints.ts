import {
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Random,
  Ref,
  Schema,
  Semaphore,
  Stream
} from 'effect'
import type { Types } from 'effect'
import { BoxHint } from '../api/merges.ts'
import { gateBranch } from '../gate/env.ts'
import { EntryState } from '../queue/entry.ts'
import { MergeQueues } from '../queue/queues.ts'
import type { QueuesState } from '../queue/queues.ts'

/**
 * The hints `merge-queue` gives the minter (box `ci-runner/ci-runner.md`, § The box queue):
 * `box-hints.json` in its state folder, which the minter reads every poll. A run an urgent hint
 * names is urgent there, ahead of every gate; a run any hint names by id the minter reads on its
 * own when GitHub's run lists leave it out (they can, for hours: web run 48379123023, 2026-12-09).
 * `merge-queue` is the file's only writer. Two kinds of hint:
 *
 * - its own: each gate run it dispatches, from its dispatch until the entry ends, by run, release
 *   (urgent for an urgent merge, the `urgent` lane, by its gate branch until the run's id is
 *   known); written from the queues' state as it changes, so a dispatch, an end, a cancel or a
 *   restart is followed;
 * - by hand: `merge-queue box urgent <repo> <run>` (the owner, an orchestrator), until it expires
 *   or is cleared (kept across restarts: read back from the file at start).
 *
 * Written whole (a temporary file beside it, then a rename: the minter never reads half), 0600, and
 * only when what it holds changes; again when the earliest hint expires, so an expired one leaves
 * the file even while the queues are quiet.
 */

/** A hint by run: what a hand hint is. */
export type RunHint = Extract<BoxHint, { readonly run: number }>

/** The hints now, and whether the file holds them (false: its write failed; the log says why). */
export type BoxHintsNow = { readonly hints: ReadonlyArray<BoxHint>; readonly written: boolean }

/** How long a hint stands at most: an urgent merge's gate run waits and runs within this. */
export const hintFor = 6 * 60 * 60

/** The hints file in the state folder. */
export const hintsFile = (stateDir: string) => `${stateDir}/box-hints.json`

/**
 * Its own hints for `state`: each merge gating with its run dispatched, for `hintFor` from its
 * dispatch (`now`, epoch ms, when it did not record one): by its run once known, release, or urgent
 * for an urgent merge, which its gate branch hints until then (a dispatch GitHub refused hints
 * nothing). A dry gate dispatches nothing: none.
 */
export const ownHints = (state: QueuesState, now: number): ReadonlyArray<BoxHint> =>
  [...state.entries.values()].flatMap((entry): ReadonlyArray<BoxHint> => {
    const { facts } = entry

    if (facts.mode === 'shared' || entry.request.dry || !EntryState.guards.Running(entry.state)) {
      return []
    }

    const urgent = entry.lane === 'urgent'

    const hint = {
      repo: entry.request.repo,
      until: Math.floor((facts.dispatchedAt ?? now) / 1000) + hintFor,
      by: 'merge-queue' as const,
      entry: entry.id
    }

    if (facts.gateRun !== undefined) {
      return [
        { ...hint, class: urgent ? ('urgent' as const) : ('release' as const), run: facts.gateRun }
      ]
    }

    // Before its run's id is known, an urgent merge's branch (a release hint names a run only).
    if (urgent && facts.dispatchedAt !== undefined && facts.dispatchRefused !== true) {
      return [{ ...hint, class: 'urgent' as const, branch: gateBranch(entry.request.pr) }]
    }

    return []
  })

export type BoxHintsOperations = {
  /** Hints run `run` of `repo` by hand for `hours`; answers the hints now. */
  readonly urgent: (repo: string, run: number, hours: number) => Effect.Effect<BoxHintsNow>
  /** Drops the hand hint of run `run` of `repo` (its own hints follow its merges); answers them. */
  readonly clear: (repo: string, run: number) => Effect.Effect<BoxHintsNow>
  /** The live hints, as the file holds them. */
  readonly current: Effect.Effect<BoxHintsNow>
}

export class BoxHints extends Context.Service<BoxHints, BoxHintsOperations>()(
  '@merge-queue/BoxHints'
) {}

const BoxHintsFile = Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(BoxHint) })

/** The file as read back: each entry checked on its own, so one bad entry drops only itself. */
const LooseHintsFile = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(Schema.Unknown)
})

const decodeLoose = Schema.decodeUnknownEffect(Schema.fromJsonString(LooseHintsFile))

const decodeHint = Schema.decodeUnknownOption(BoxHint)

const encodeFile = Schema.encodeEffect(Schema.fromJsonString(BoxHintsFile))

const sameHints = (left: ReadonlyArray<BoxHint>, right: ReadonlyArray<BoxHint>) =>
  JSON.stringify(left) === JSON.stringify(right)

const isRunHint = (hint: BoxHint): hint is RunHint => 'run' in hint

/** Not the hint of run `run` of `repo`. */
const otherThan = (repo: string, run: number) => (hint: RunHint) =>
  !(hint.repo === repo && hint.run === run)

/**
 * The hints over `file`: the hand hints read back from it (entry by entry: an unreadable one is
 * dropped and logged), its own from the queues' state, the file written at start, after each
 * change of either and when the earliest hint expires (expired hints dropped as it writes).
 * Temporary files a stopped write left are removed at start. A write that fails is logged,
 * answered (`written`) and tried again at the next change: never fatal to the service.
 */
export const boxHintsLayer = (file: string) =>
  Layer.effect(BoxHints)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const queues = yield* MergeQueues
      const scope = yield* Effect.scope

      const nowSeconds = Effect.map(
        Effect.clockWith(clock => clock.currentTimeMillis),
        at => Math.floor(at / 1000)
      )

      const folder = path.dirname(file)

      const leftover = (name: string) =>
        name.startsWith(`${path.basename(file)}.`) && name.endsWith('.tmp')

      yield* fs.readDirectory(folder).pipe(
        Effect.flatMap(names =>
          Effect.forEach(names.filter(leftover), name =>
            fs.remove(path.join(folder, name), { force: true })
          )
        ),
        Effect.ignore
      )

      const read = yield* fs.readFileString(file).pipe(
        Effect.option,
        Effect.flatMap(
          Option.match({
            // No file yet: no hint, nothing to say.
            onNone: () => Effect.succeed<ReadonlyArray<RunHint>>([]),
            onSome: text =>
              decodeLoose(text).pipe(
                Effect.flatMap(found => {
                  const hints = found.entries.flatMap(each => Option.toArray(decodeHint(each)))
                  const hand = hints.filter(isRunHint).filter(hint => hint.by === 'hand')
                  const dropped = found.entries.length - hints.length

                  return dropped === 0
                    ? Effect.succeed(hand)
                    : Effect.logWarning(
                        `box hints: dropped ${dropped} unreadable entries of ${file}`
                      ).pipe(Effect.as(hand))
                }),
                Effect.catch(error =>
                  Effect.logWarning(
                    `box hints: ${file} unreadable, no hand hint kept: ${String(error)}`
                  ).pipe(Effect.as<ReadonlyArray<RunHint>>([]))
                )
              )
          })
        )
      )

      const hand = yield* Ref.make<ReadonlyArray<RunHint>>(read)
      const written = yield* Ref.make<ReadonlyArray<BoxHint> | undefined>(undefined)
      const expiry = yield* Ref.make<Fiber.Fiber<void> | undefined>(undefined)
      const lock = yield* Semaphore.make(1)

      // Whole or not at all: a temporary file in the same folder, renamed over the old one.
      const writeWhole = (hints: ReadonlyArray<BoxHint>) =>
        Effect.gen(function* () {
          const text = yield* encodeFile({ version: 1, entries: hints })
          const temporary = `${file}.${yield* Random.nextIntBetween(0, 1_000_000_000)}.tmp`

          yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 })
          yield* fs.writeFileString(temporary, `${text}\n`, { mode: 0o600 }).pipe(
            Effect.andThen(fs.rename(temporary, file)),
            // A write or rename that failed leaves no temporary file behind.
            Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true })))
          )
        })

      const sync: Effect.Effect<BoxHintsNow> = lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* nowSeconds
          const state = yield* queues.state
          const own = ownHints(state, now * 1000).filter(hint => hint.until > now)
          const kept = (yield* Ref.get(hand)).filter(hint => hint.until > now)

          yield* Ref.set(hand, kept)

          const hints = [...own, ...kept]

          yield* expireAt(hints, now)

          const last = yield* Ref.get(written)

          if (last !== undefined && sameHints(last, hints)) return { hints, written: true }

          const done = yield* writeWhole(hints).pipe(
            Effect.andThen(Ref.set(written, hints)),
            Effect.as(true),
            Effect.catch(error =>
              Effect.logError(`box hints: could not write ${file}: ${String(error)}`).pipe(
                Effect.as(false)
              )
            )
          )

          return { hints, written: done }
        })
      )

      // The next sync when the earliest hint expires (the one before replaced): it forks the sync
      // rather than running it, so the sync's own reschedule never interrupts the fiber it runs in.
      function expireAt(hints: ReadonlyArray<BoxHint>, now: number) {
        return Effect.gen(function* () {
          const previous = yield* Ref.get(expiry)

          if (previous !== undefined) yield* Fiber.interrupt(previous)

          if (hints.length === 0) return yield* Ref.set(expiry, undefined)

          const earliest = Math.min(...hints.map(hint => hint.until))

          const next = yield* Effect.sleep(Duration.seconds(earliest - now)).pipe(
            Effect.andThen(Effect.forkIn(sync, scope)),
            Effect.asVoid,
            Effect.forkIn(scope)
          )

          yield* Ref.set(expiry, next)
        })
      }

      yield* sync

      // Its own hints follow the queues: each change of their state (a dispatch, an end, a cancel).
      yield* queues.changes.pipe(
        Stream.runForEach(() => sync),
        Effect.forkIn(scope)
      )

      const operations: BoxHintsOperations = {
        urgent: (repo, run, hours) =>
          Effect.gen(function* () {
            const now = yield* nowSeconds

            const hint: Types.Mutable<RunHint> = {
              repo,
              run,
              class: 'urgent',
              until: now + Math.round(hours * 3600),
              by: 'hand'
            }

            yield* Ref.update(hand, hints => [...hints.filter(otherThan(repo, run)), hint])

            return yield* sync
          }),
        clear: (repo, run) =>
          Ref.update(hand, hints => hints.filter(otherThan(repo, run))).pipe(Effect.andThen(sync)),
        current: sync
      }

      return operations
    })
  )
