import { Effect, Option } from 'effect'
import { setTimeout as delay } from 'node:timers/promises'
import { it } from 'vitest'

// A zero-delay `setTimeout`, or one with no delay, takes a macrotask turn: no wall-time wait.
it('takes macrotask turns', async () => {
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve))
  await new Promise<void>(resolve => setTimeout(() => resolve(), 0))
  await delay(0)
  await delay()
})

// A namespace's `map` or `flatMap` runs its callback once: a turn there is one turn, not rounds.
it('takes one turn in a one-shot callback', async () => {
  const turn = Option.map(Option.some(0), () => new Promise(resolve => setTimeout(resolve, 0)))

  await Option.getOrUndefined(turn)
})

export const oneShot = Effect.succeed(0).pipe(Effect.flatMap(() => Effect.promise(() => delay(0))))
