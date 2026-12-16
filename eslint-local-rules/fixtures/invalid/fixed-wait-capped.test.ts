import { Effect } from 'effect'

// Two waits where the cap is 1: above its cap, every wait of the file is reported.
export const first = Effect.sleep('10 millis')

export const second = Effect.sleep('10 millis')
