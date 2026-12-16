import { Effect } from 'effect'

// One wait where the cap is 2: a cap above its file's count is reported, so it is lowered.
export const only = Effect.sleep('10 millis')
