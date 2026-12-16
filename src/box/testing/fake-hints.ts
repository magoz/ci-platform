import { Effect, Layer, Ref } from 'effect'
import { BoxHints } from '../hints.ts'
import type { BoxHintsOperations, RunHint } from '../hints.ts'

/**
 * The minter's hints in memory, by hand only (the service's own follow its queues: `hints.ts`),
 * always written.
 */
export const fakeBoxHints = Effect.gen(function* () {
  const hints = yield* Ref.make<ReadonlyArray<RunHint>>([])

  const others = (repo: string, run: number) => (each: RunHint) =>
    !(each.repo === repo && each.run === run)

  const now = (list: ReadonlyArray<RunHint>) => ({ hints: list, written: true })

  const operations: BoxHintsOperations = {
    urgent: (repo, run, hours) => {
      const hint: RunHint = {
        repo,
        run,
        class: 'urgent',
        until: 1_796_770_000 + Math.round(hours * 3600),
        by: 'hand'
      }

      return Ref.updateAndGet(hints, list => [...list.filter(others(repo, run)), hint]).pipe(
        Effect.map(now)
      )
    },
    clear: (repo, run) =>
      Ref.updateAndGet(hints, list => list.filter(others(repo, run))).pipe(Effect.map(now)),
    current: Ref.get(hints).pipe(Effect.map(now))
  }

  return { operations, layer: Layer.succeed(BoxHints)(operations), hints: Ref.get(hints) }
})

/** `fakeBoxHints` as a layer of its own (a fresh memory each time it is built). */
export const fakeBoxHintsLayer = Layer.effect(BoxHints)(
  Effect.map(fakeBoxHints, fake => fake.operations)
)
