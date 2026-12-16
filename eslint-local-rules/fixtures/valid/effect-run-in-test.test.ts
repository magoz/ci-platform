import { Effect } from 'effect'
import { describe, expect, it } from '@effect/vitest'

const program = Effect.succeed(1)

// Module scope builds fixtures; a describe body is collection, not a test.
export const fixture = Effect.runSync(program)

describe('fakes', () => {
  const describeFixture = Effect.runSync(program)

  // A fake that adapts an Effect to a Promise port runs it in its own function.
  const port = { read: () => Effect.runPromise(program) }

  it.effect('yields the program', () =>
    Effect.gen(function* () {
      expect(yield* program).toBe(describeFixture)
      expect(yield* Effect.promise(port.read)).toBe(1)
    })
  )

  // Documented limit: a helper that runs its argument bypasses the rule.
  const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

  it('uses a helper', async () => {
    expect(await run(program)).toBe(1)
  })

  // A run inside a nested function of a test body is out of scope (the rule's documented limit).
  it('nests a run', () => {
    const read = () => Effect.runSync(program)

    expect(read()).toBe(1)
  })

  // Another library's `test` method is not a test API.
  it.effect('regex test', () => Effect.sync(() => expect(/1/.test('1')).toBe(true)))
})
