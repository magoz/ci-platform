import { Effect, Fiber, TestClock } from 'effect'
import { EventEmitter } from 'node:events'
import { expect, it } from '@effect/vitest'

it.effect('sleeps under the test clock', () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.sleep('30 seconds'))

    yield* TestClock.adjust('30 seconds')
    yield* Fiber.join(fiber)
  })
)

it.effect.each([1, 2])('sleeps under the test clock in each case %s', millis =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.sleep(`${millis} millis`))

    yield* TestClock.adjust(`${millis} millis`)
    yield* Fiber.join(fiber)
  })
)

it('schedules work and waits on its event', async () => {
  const emitter = new EventEmitter()
  const done = new Promise(resolve => emitter.once('done', resolve))

  setTimeout(() => emitter.emit('done'), 10)

  // A deadline that rejects bounds the wait for the event: it is no wait itself.
  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error('no event')), 1_000))
  ])
  // A deadline that resolves, raced against the event, bounds it too.
  await Promise.race([done, new Promise(resolve => setTimeout(resolve, 1_000))])
  expect(emitter.listenerCount('done')).toBe(0)
})

/* oxlint-disable */
export const unrelated = 1
/* oxlint-enable */

it.live('proves an absence within a bounded time', () =>
  Effect.gen(function* () {
    let writes = 0

    // eslint-disable-next-line local/no-fixed-wait-in-test -- absence: no second write
    yield* Effect.sleep('50 millis')
    expect(writes).toBe(0)
    writes += 1
  })
)

it.live('presses as long as a long press', () =>
  Effect.gen(function* () {
    // oxlint-disable-next-line local/no-fixed-wait-in-test -- elapsed: a press held 700 ms
    yield* Effect.sleep('700 millis')
  })
)

it.effect('proves an absence on the test clock, no wall wait', () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.succeed(1).pipe(Effect.delay('1 second')))

    yield* TestClock.adjust('999 millis')
    expect(fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust('1 millis')
    yield* Fiber.join(fiber)
  })
)
