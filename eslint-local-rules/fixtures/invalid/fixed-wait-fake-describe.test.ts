import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('on fake timers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('waits on the fake clock', async () => {
    const waited = new Promise(resolve => setTimeout(resolve, 50))

    await vi.advanceTimersByTimeAsync(50)
    await waited
  })

  it('goes back to real timers', async () => {
    vi.useRealTimers()
    await new Promise(resolve => setTimeout(resolve, 50))
  })
})

describe('on real timers', () => {
  it('waits on the wall clock', async () => {
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(1).toBe(1)
  })
})

// A helper the real tests can call: not every test runs on fake timers.
export const later = () => new Promise(resolve => setTimeout(resolve, 10))
