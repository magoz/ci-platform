import { Effect } from 'effect'

// A `testing/` directory holds test support: a rejected import there fails the test using it.
export const inTesting = Effect.promise(() => import('./module'))
