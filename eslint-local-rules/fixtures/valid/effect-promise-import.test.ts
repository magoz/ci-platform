import { Effect } from 'effect'

// In a test a rejected import fails the test, which is what it should do.
export const inTest = Effect.promise(() => import('./module'))
