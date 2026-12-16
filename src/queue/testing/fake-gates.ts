import { Deferred, Effect, Layer, Option, Queue, Ref } from 'effect'
import type { DeployOutcome } from '../../gate/deploy.ts'
import type { JournalOperations } from '../../gate/journal.ts'
import type { GateFacts, GateOutcome } from '../../gate/model.ts'
import type { GateRequest } from '../../gate/request.ts'
import type { Sha } from '../../github/types.ts'
import { Gates } from '../gates.ts'
import type { GatesOperations } from '../gates.ts'

/** A gate the fake started: its request, the facts it resumed with, and its journal. */
export type StartedGate = {
  readonly request: GateRequest
  readonly facts: GateFacts
  readonly journal: JournalOperations
}

/** A deploy watch the fake started: the merge it watches and the run it already knew. */
export type StartedWatch = {
  readonly request: GateRequest
  readonly sha: Sha
  readonly known: Option.Option<number>
  readonly onRun: (run: number) => Effect.Effect<void>
}

/**
 * Scripted gates for the queue's tests: a gate enters `preparing`, says it started, and ends when
 * the test ends it (`finish`) with the outcome it gives; a deploy watch likewise (`deployed`).
 * Interrupted, a gate just stops, as the real one does.
 */
export const fakeGates = Effect.gen(function* () {
  const started = yield* Queue.unbounded<StartedGate>()
  const watches = yield* Queue.unbounded<StartedWatch>()
  const outcomes = yield* Ref.make<ReadonlyMap<number, Deferred.Deferred<GateOutcome>>>(new Map())
  const deploys = yield* Ref.make<ReadonlyMap<number, Deferred.Deferred<DeployOutcome>>>(new Map())
  const cleaned = yield* Ref.make<ReadonlyArray<number>>([])
  // While set, a cleanup waits for it to be released.
  const held = yield* Ref.make(Option.none<Deferred.Deferred<void>>())

  // One deferred per key, made by whichever side asks first.
  const slot = <K, A>(ref: Ref.Ref<ReadonlyMap<K, Deferred.Deferred<A>>>, key: K) =>
    Ref.modify(ref, map => {
      const found = map.get(key)

      if (found !== undefined) return [found, map] as const

      const made = Deferred.makeUnsafe<A>()

      return [made, new Map(map).set(key, made)] as const
    })

  const operations: GatesOperations = {
    run: (request, journal) =>
      Effect.gen(function* () {
        const facts = yield* journal.facts

        yield* journal.stage('preparing')
        yield* Queue.offer(started, { request, facts, journal })

        const outcome = yield* Deferred.await(yield* slot(outcomes, request.pr))

        yield* journal.stage('done')

        return outcome
      }),
    cleanup: request =>
      Ref.get(held).pipe(
        Effect.flatMap(hold =>
          Option.match(hold, { onNone: () => Effect.void, onSome: Deferred.await })
        ),
        Effect.andThen(Ref.update(cleaned, list => [...list, request.pr]))
      ),
    title: request => Effect.succeedSome(`PR ${request.pr}`),
    parity: (request, _journal, dry, tmRun) =>
      Effect.succeed({
        repo: request.repo,
        pr: request.pr,
        head: request.head,
        tree: { result: 'match', tm: dry.tree, mergeQueue: dry.tree },
        review: { result: 'unknown', note: `tm.sh's run: ${Option.getOrElse(tmRun, () => 0)}` },
        title: { result: 'unknown', note: 'not merged yet' },
        body: { result: 'unknown', note: 'not merged yet' }
      }),
    watchDeploy: (request, _journal, sha, known, onRun) =>
      Effect.gen(function* () {
        yield* Queue.offer(watches, { request, sha, known, onRun })

        return yield* Deferred.await(yield* slot(deploys, request.pr))
      })
  }

  return {
    layer: Layer.succeed(Gates)(operations),
    /** The next gate to start (waits for it). */
    nextStarted: Queue.take(started),
    /**
     * The gate started since, if any, once every fiber ready to run has had its turn (none: no
     * gate started).
     */
    startedYet: Effect.repeat(Effect.yieldNow, { times: 50 }).pipe(
      Effect.andThen(Queue.poll(started))
    ),
    /** The next deploy watch to start (waits for it). */
    nextWatch: Queue.take(watches),
    /** Ends the gate of `pr` with `outcome` (now, or when it starts). */
    finish: (pr: number, outcome: GateOutcome) =>
      slot(outcomes, pr).pipe(Effect.flatMap(deferred => Deferred.succeed(deferred, outcome))),
    /** The gate of `pr` dies (a bug, a state it cannot write). */
    crash: (pr: number, defect: Error) =>
      slot(outcomes, pr).pipe(Effect.flatMap(deferred => Deferred.die(deferred, defect))),
    /** Ends the deploy watch of `pr` with `outcome`. */
    deployed: (pr: number, outcome: DeployOutcome) =>
      slot(deploys, pr).pipe(Effect.flatMap(deferred => Deferred.succeed(deferred, outcome))),
    /** Cleanups wait from now until `releaseCleanups`. */
    holdCleanups: Deferred.make<void>().pipe(
      Effect.flatMap(hold => Ref.set(held, Option.some(hold)))
    ),
    releaseCleanups: Ref.get(held).pipe(
      Effect.flatMap(hold =>
        Option.match(hold, {
          onNone: () => Effect.void,
          onSome: deferred => Deferred.succeed(deferred, undefined).pipe(Effect.asVoid)
        })
      ),
      Effect.andThen(Ref.set(held, Option.none()))
    ),
    /** The PRs whose gates were cleaned up after a cancel, in order. */
    cleaned: Ref.get(cleaned)
  }
})
