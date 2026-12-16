import { Effect as E } from 'effect'
import { Effect } from 'effect'
import { delay as pause, sleep } from 'effect/Effect'
import * as Fx from 'effect/Effect'
import * as timers from 'node:timers/promises'
import { it } from '@effect/vitest'

it.live('waits through other names', () =>
  Effect.gen(function* () {
    yield* sleep('5 millis')
    yield* Fx.sleep('5 millis')
    yield* E.sleep('5 millis')
    yield* Effect.succeed(1).pipe(Effect.delay('5 millis'))
    yield* Effect.succeed(1).pipe(pause('5 millis'))
  })
)

it('waits on node timers through a namespace', async () => {
  await timers.setTimeout(5)
  await timers.scheduler.wait(5)
})
