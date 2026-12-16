import { beforeEach, expect, it, vi } from 'vitest'

// Fake timers: a `setTimeout` waits only as long as the test advances the clock.
beforeEach(() => {
  vi.useFakeTimers()
})

it('waits on the fake clock', async () => {
  let done = false
  const waited = new Promise(resolve => setTimeout(resolve, 50)).then(() => {
    done = true
  })

  await vi.advanceTimersByTimeAsync(50)
  await waited
  expect(done).toBe(true)
})

it('turns fake timers on in its own body', async () => {
  vi.useFakeTimers()

  const waited = new Promise(resolve => setTimeout(resolve, 50))

  await vi.advanceTimersByTimeAsync(50)
  await waited
})

// Every test runs on fake timers (the top-level hook), so a helper's `setTimeout` does too.
export const later = () => new Promise(resolve => setTimeout(resolve, 10))
