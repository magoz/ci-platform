import { Effect } from 'effect'

// oxlint-disable-next-line local/no-fixed-wait-in-test
export const unexplained = Effect.sleep('1 millis')

export const a = Effect.sleep('1 millis') // oxlint-disable-line local/no-fixed-wait-in-test -- x

// eslint-disable-next-line -- no rule list: every rule on the next line
export const everyRule = Effect.sleep('1 millis')

/* oxlint-disable */
export const rest = Effect.sleep('1 millis')
/* oxlint-enable */
