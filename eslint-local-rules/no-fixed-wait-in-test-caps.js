/**
 * The cap list of `local/no-fixed-wait-in-test`, a ratchet: per file, the most fixed waits it may
 * hold. `merge-queue` started with none, so no file may hold one: wait on the event (web's list,
 * which this rule came with, capped the files that held waits when it landed there).
 */
export const FIXED_WAIT_CAPS = new Map()
