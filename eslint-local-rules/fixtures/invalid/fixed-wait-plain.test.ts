import { Effect, TestClock } from 'effect'
import { it } from '@effect/vitest'

// The file drives the test clock, but a plain test runs the helper on the wall clock.
const after = (millis: number) => Effect.sleep(`${millis} millis`)

it.effect('adjusts the clock', () =>
  Effect.gen(function* () {
    yield* Effect.forkChild(after(10))
    yield* TestClock.adjust('10 millis')
  })
)

it('runs plain', async () => {
  void after(10)
})
