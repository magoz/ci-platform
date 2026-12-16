/**
 * @fileoverview The file's own header, before its first code, may stand apart.
 */

import { strict } from 'node:assert'

/** Attached directly. */
export const attached = 1

/** Attached through a directive comment, which documents nothing itself. */
// eslint-disable-next-line local/no-catch-cause
export const throughDirective = 2

/** Attached through a Vitest environment directive. */
// @vitest-environment node
export const throughVitest = 3

export const members = {
  /** A property's doc. */
  first: 1,

  // A plain comment stands apart freely.

  second: 2
}

strict.equal(attached + throughDirective + members.first, 4)
