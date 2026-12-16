import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import { isPort, servicesFor } from './commands.ts'

describe('ci serve', () => {
  const fresh = {
    runner: false,
    queue: false,
    file: Option.none(),
    stateDir: Option.none()
  }

  it('uses installation defaults only without service flags or queue paths', () => {
    expect(servicesFor(fresh)).toBe('auto')
    expect(servicesFor({ ...fresh, file: Option.some('/custom/config.json') })).toBe('queue')
    expect(servicesFor({ ...fresh, stateDir: Option.some('/custom/state') })).toBe('queue')
    expect(servicesFor({ ...fresh, queue: true })).toBe('queue')
    expect(servicesFor({ ...fresh, runner: true })).toBe('runner')
    expect(servicesFor({ ...fresh, runner: true, queue: true })).toBe('both')
  })
})

describe('isPort', () => {
  it('takes 1 to 65535, and no fraction, zero or larger number', () => {
    expect([1, 8321, 65_535].map(isPort)).toEqual([true, true, true])
    expect([0, -1, 65_536, 80.5].map(isPort)).toEqual([false, false, false, false])
  })
})
