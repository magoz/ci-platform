import { Effect } from 'effect'
import { scheduler, setTimeout as delay } from 'node:timers/promises'
import { expect, it } from '@effect/vitest'

it.live('sleeps on the wall clock', () =>
  Effect.gen(function* () {
    yield* Effect.sleep('50 millis')
    yield* Effect['sleep']('5 millis')
    expect(1).toBe(1)
  })
)

it('waits in a plain test', async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
  await new Promise<void>(resolve => setTimeout(() => resolve(), 30))
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve()
    }, 30)
  })
  await delay(30)
  await scheduler.wait(30)
})

// A helper's sleep, in a file that runs live tests, runs on the wall clock.
export const settle = Effect.sleep('20 millis')

// eslint-disable-next-line local/no-fixed-wait-in-test
export const unexplained = Effect.sleep('1 millis')

// eslint-disable-next-line local/no-fixed-wait-in-test --
export const blankReason = Effect.sleep('1 millis')

export const sameLine = Effect.sleep('1 millis') // eslint-disable-line local/no-fixed-wait-in-test

/* eslint-disable local/no-fixed-wait-in-test -- absence: hides the rest of the file */
export const hidden = Effect.sleep('1 millis')
/* eslint-enable local/no-fixed-wait-in-test */
