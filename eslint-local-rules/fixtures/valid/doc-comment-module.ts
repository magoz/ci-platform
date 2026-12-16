import { strict } from 'node:assert'

/**
 * The module's own note, after its imports: it documents the file, and stands apart from the first
 * declaration and that declaration's doc.
 */

/** The first declaration's doc. */
export const first = 1

strict.equal(first, 1)
