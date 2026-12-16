import { Effect } from 'effect'

// A helper module, not a test: its waits are bounded helpers the tests call, never read.
export const pause = Effect.sleep('10 millis')

export const later = () => new Promise(resolve => setTimeout(resolve, 10))
