import { Effect, Fiber, TestClock } from 'effect'
import { it } from '@effect/vitest'

// A helper's sleep in a file that drives the test clock and runs no live test: test-clock time.
const after = (millis: number) => Effect.sleep(`${millis} millis`)

it.effect('runs the helper under the test clock', () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(after(10))

    yield* TestClock.adjust('10 millis')
    yield* Fiber.join(fiber)
  })
)
