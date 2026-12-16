import { Effect, TestClock } from 'effect'
import { it } from '@effect/vitest'

// The file drives the test clock but also runs a live test: the helper's sleep may run on either.
const after = (millis: number) => Effect.sleep(`${millis} millis`)

it.effect('adjusts the clock', () =>
  Effect.gen(function* () {
    yield* Effect.forkChild(after(10))
    yield* TestClock.adjust('10 millis')
  })
)

it.live('runs live', () => after(10))
