import { Effect } from 'effect'

// One wait where the cap is 1: at or below its cap, a file passes.
export const only = Effect.sleep('10 millis')
