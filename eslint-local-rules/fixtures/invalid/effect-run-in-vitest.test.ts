import { Effect } from 'effect'
import { expect, it } from 'vitest'

// The test API from plain Vitest: the rule does not depend on where `it` comes from.
it('runs from vitest', () => {
  expect(Effect.runSync(Effect.succeed(1))).toBe(1)
})
