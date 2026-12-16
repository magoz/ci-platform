import { Effect } from 'effect'
import { setTimeout as delay } from 'node:timers/promises'
import { it } from 'vitest'

// A delay that is not a literal zero is read as a wait, whatever it holds.
const zero = 0

it('waits a delay the rule cannot read', async () => {
  await new Promise(resolve => setTimeout(resolve, zero))
  await new Promise(resolve => setTimeout(resolve, 1))
})

// Turns taken in a loop poll until something happens: a wait, however short each turn.
it('turns in loops until something happens', async () => {
  let done = false

  for (let turn = 0; turn < 100 && !done; turn += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  while (!done) {
    done = true
    await new Promise(resolve => setTimeout(resolve))
  }

  do {
    await delay(0)
  } while (!done)

  // An array's loop helper, here a chain of awaited rounds, is a loop's body too.
  await [1, 2, 3].reduce(async previous => {
    await previous
    await delay()
  }, Promise.resolve())
})

// Effect's loops run their callback once per round.
export const rounds = Effect.forEach([1, 2, 3], () => Effect.promise(() => delay(0)))
