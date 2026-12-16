import { Context, Effect, Layer, Ref } from 'effect'
import type { GateFacts, GateStage } from './model.ts'

export type JournalOperations = {
  /** The facts recorded so far (none on a first run; a resume reads its own). */
  readonly facts: Effect.Effect<GateFacts>
  /** Adds facts (each written once it holds). */
  readonly record: (facts: GateFacts) => Effect.Effect<void>
  /** The gate entered `stage`. */
  readonly stage: (stage: GateStage) => Effect.Effect<void>
  /** The stage the gate is in (the last it entered; `queued` before any). */
  readonly currentStage: Effect.Effect<GateStage>
  /** One line for the entry's log (what the gate did and saw, as tm.sh's log said it). */
  readonly log: (line: string) => Effect.Effect<void>
}

/**
 * One gate's journal: its facts (what a resume needs), its stage and its log. Phase 4 keeps it in
 * the `Store` (one document and one log per entry); here and in tests, memory.
 */
export class Journal extends Context.Service<Journal, JournalOperations>()(
  '@merge-queue/Journal'
) {}

/** A journal in memory, with what it recorded for the test to read. */
export const memoryJournal = (initial: GateFacts = {}) =>
  Effect.gen(function* () {
    const facts = yield* Ref.make<GateFacts>(initial)
    const stages = yield* Ref.make<ReadonlyArray<GateStage>>([])
    const lines = yield* Ref.make<ReadonlyArray<string>>([])

    const operations: JournalOperations = {
      facts: Ref.get(facts),
      record: added => Ref.update(facts, current => ({ ...current, ...added })),
      stage: stage => Ref.update(stages, list => [...list, stage]),
      currentStage: Ref.get(stages).pipe(Effect.map(list => list.at(-1) ?? 'queued')),
      log: line => Ref.update(lines, list => [...list, line])
    }

    return {
      layer: Layer.succeed(Journal)(operations),
      facts: Ref.get(facts),
      stages: Ref.get(stages),
      lines: Ref.get(lines)
    }
  })
