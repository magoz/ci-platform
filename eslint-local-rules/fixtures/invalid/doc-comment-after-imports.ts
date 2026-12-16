import { strict } from 'node:assert'

/** A field being edited: the text typed, and the saved value it started from. */

// "Added by you, 3 Mar": a helper slipped in between the doc and its declaration.
const addedLine = (byOwner: boolean) => (byOwner ? 'you' : 'web')

export const Draft = { base: '', text: addedLine(true) }

strict.equal(Draft.base, '')
