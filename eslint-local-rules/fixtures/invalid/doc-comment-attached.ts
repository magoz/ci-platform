export const before = 0

/** The draft a form edits, before it is saved. */

export const detachedByBlankLine = 1

/** What a todo row shows: its title and when it was added. */
// "Added by you, 3 Mar": a helper slipped in between.
const addedLine = (byOwner: boolean) => (byOwner ? 'you' : 'web')

export const usesAddedLine = addedLine(true)

export const documented = {
  first: 1
  /** Documents nothing: only the closing brace follows. */
}
