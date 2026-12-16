import { describe, expect, it } from 'vitest'
import { Option } from 'effect'
import { listenerSlotsOf, minterOwnSlots, parseEnv } from './env.ts'

describe('the minter’s own slots', () => {
  it('reads CI_LISTENER_SLOTS as the box does: numbers and ranges, a bad part none', () => {
    expect(listenerSlotsOf('7-16')).toEqual(Option.some([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]))
    expect(listenerSlotsOf('4-6, 9')).toEqual(Option.some([4, 5, 6, 9]))
    expect(listenerSlotsOf('')).toEqual(Option.some([]))

    for (const bad of ['13-', '0', '20', '16-13', 'a']) {
      expect(listenerSlotsOf(bad)).toEqual(Option.none())
    }
  })

  it('counts the slots up to CI_SLOTS the listener does not have; an unreadable split none', () => {
    const own = (text: string) => minterOwnSlots(parseEnv(text))

    expect(own('CI_SLOTS=16\n')).toBe(16)
    expect(own("CI_SLOTS=16\nCI_LISTENER_SLOTS='7-16'\n")).toBe(6)
    // Step 4d's split: every slot the listener's.
    expect(own("CI_SLOTS=16\nCI_LISTENER_SLOTS='1-16'\n")).toBe(0)
    expect(own("CI_SLOTS=10\nCI_LISTENER_SLOTS='7-16'\n")).toBe(6)
    // The box fails closed: a CI_LISTENER_SLOTS it cannot read gives the listener every slot.
    expect(own("CI_SLOTS=16\nCI_LISTENER_SLOTS='13-'\n")).toBe(0)
  })
})
