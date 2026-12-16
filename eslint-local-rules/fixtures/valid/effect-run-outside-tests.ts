import { Effect } from 'effect'

declare const it: (name: string, fn: () => unknown) => void

// Not a test file, so the rule does not apply.
it('a non-test file', () => Effect.runSync(Effect.succeed(1)))
