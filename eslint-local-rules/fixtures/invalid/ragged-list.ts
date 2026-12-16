declare const named: string

// A part whose line could still take the next part's first word: reported, in an area the list of
// areas names (test.oxlintrc.json names this file).
export const inFrame = [
  `${named} is over a frame of the page, which a click at a single point does not reach at all:`,
  'click the',
  "frame's refs from a snapshot instead (a frame whose content was not read has none yet: so ask",
  'the owner, browser_extension_handoff).'
].join(' ')

// Filled to the width, a sentence ending late, and a last part left one short word: none reported.
export const filled = [
  'Clicks an element (by its ref from the latest snapshot) in a tab you opened; returns the',
  'snapshot of the page it leaves, and the files it downloads, as session files it lists here.',
  'Only when nothing you need has a ref (a canvas, a map, a control the snapshot misses), click',
  'a point.'
].join(' ')

// A list joined with something else is not one text: not read.
export const lines = ['first line', 'second line'].join('\n')

// A comment parts a list: the part before it is not judged against the element after it.
export const noted = [
  'A first element of a list that fills its line, as a hand-wrapped list has it, with more words.',
  'A short part.',
  // why: the next element starts a new thought.
  'Then a last element, long enough that it could never follow on the line of the part before it.'
].join(' ')

// A class list is grouped by meaning, not filled: not read.
export const toggleClass = [
  'relative flex min-h-10 items-center gap-2 rounded-md px-3 text-sm font-medium text-foreground',
  'pointer-coarse:min-h-11',
  'outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-[3px]'
].join(' ')

declare const available: ReadonlyArray<string>

// A part that is only an interpolation reads as no text of its own: reported.
export const passOne = [
  `Several Google accounts are connected without an email on this workspace; pass one of:`,
  `${available.join(', ')}.`
].join(' ')
