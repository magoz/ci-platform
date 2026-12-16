/**
 * @fileoverview Splits a string or template literal's source into parts that join back to it.
 *
 * `local/max-string-width`'s fix (`bun run string-width --fix`): a literal past the width becomes
 * parts joined with `' '`, each at most `maxWidth` characters of source where it can be. A split
 * falls only on a space in the literal's text (never inside a `${…}`) that no backslash escapes,
 * and drops exactly that space, so the parts joined with one space are the original value. Each
 * part is filled to the width, as the sibling `[...].join(' ')` lists are, but ends at a sentence
 * (`.`, `!` or `?`) when one falls in the last 30% of the width, so no part is a stub. No split
 * falls in the run of spaces after a newline (a header fold, code indent), inside a code span
 * (`` `…` ``) or inside an inline call's parentheses (`name({ … })`), a last part that would be one
 * short word takes words from the part before, and a word longer than the width means no split at
 * all, as no part could fit it.
 */

const sentenceEnd = /[.!?]/

// An abbreviation's period ends no sentence: "for each row, e.g. the plan" goes on.
const abbreviationEnd = /(?:^|[\s(])(?:e\.g|i\.e)\.$/i

/** Whether text ends a sentence: `.`, `!` or `?`, not an abbreviation's period. */
const endsSentence = text => sentenceEnd.test(text.at(-1) ?? '') && !abbreviationEnd.test(text)

// How full a part must be to end at a sentence rather than fill on.
const sentenceShare = 0.7

/** Whether the character at `index` is a space no backslash escapes. */
const unescapedSpace = (source, index) => {
  if (source[index] !== ' ') return false

  let backslashes = 0

  for (let at = index - 1; at >= 0 && source[at] === '\\'; at -= 1) backslashes += 1

  return backslashes % 2 === 0
}

/** A part's source: its delimiters, or single quotes for a template part with nothing to keep. */
const partSource = (open, body, close) => {
  if (open !== '`') return `${open}${body}${close}`

  return body.includes('${') || body.includes("'") || body.includes('\\`')
    ? `\`${body}\``
    : `'${body}'`
}

// The run of spaces after a newline (a `\n` escape or a line break) indents or folds a line of the
// value, a MIME header fold or code: it stays whole in its part.
const startsLine = (source, index) => {
  let at = index - 1

  while (source[at] === ' ') at -= 1

  if (source[at] === '\n') return true

  let backslashes = 0

  for (let before = at - 2; before >= 0 && source[before] === '\\'; before -= 1) backslashes += 1

  return source[at] === 'n' && source[at - 1] === '\\' && backslashes % 2 === 0
}

/** Whether the character at `index` follows an even run of backslashes: no escape reaches it. */
const unescaped = (source, index) => {
  let backslashes = 0

  for (let at = index - 1; at >= 0 && source[at] === '\\'; at -= 1) backslashes += 1

  return backslashes % 2 === 0
}

// The bracket each opening one closes with.
const bracketCloses = new Map([
  ['[', ']'],
  ['{', '}']
])

/**
 * The spans of a literal's text no split may fall in, as `bun run docs:check` splits no code span:
 * a code span between two backticks (escaped ones in a template), an inline call's parentheses,
 * `gmail_get_attachment({ … })`, a `(` right after a word character, and an HTML or JSX tag, `<`
 * then a letter, `/` or `>`, to the `>` that closes it outside its braces (`=>` closes none). A
 * path joined by arrows, `Settings → Integrations`, is held from the word before its first `→` to
 * the word after its last. Prose parentheses, after a space, and a comparison's `<` stay
 * splittable. A backtick, a parenthesis or a tag left unmatched holds nothing.
 */
const heldSpans = (source, ranges, maxWidth = Infinity) => {
  const template = source[0] === '`'

  const indexes = ranges.flatMap(({ start, end }) =>
    Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset)
  )

  const ticks = indexes.filter(index =>
    template
      ? source[index] === '`' && source[index - 1] === '\\' && unescaped(source, index - 1)
      : source[index] === '`'
  )

  const spans = []

  for (let pair = 0; pair + 1 < ticks.length; pair += 2) spans.push([ticks[pair], ticks[pair + 1]])

  const inCode = index => spans.some(([from, to]) => index > from && index < to)

  // A bracket pair, `[min, max]` or `{ topLeft?; topRight? }`, when it fits a part: a longer one
  // (a whole type signature) is not held, only the pairs inside it that fit.
  for (const [position, index] of indexes.entries()) {
    const open = source[index] ?? ''
    const close = bracketCloses.get(open)

    if (close === undefined || inCode(index)) continue

    let depth = 0

    for (const end of indexes.slice(position)) {
      if (source[end] === open) depth += 1
      else if (source[end] === close) depth -= 1

      if (depth === 0) {
        if (end - index + 1 + 2 <= maxWidth) spans.push([index, end])

        break
      }
    }
  }

  // A word, a spaced arrow, a word: each arrow holds the words on either side of it.
  for (const index of indexes) {
    if (source[index] !== '→' || source[index - 1] !== ' ' || source[index + 1] !== ' ') continue

    let from = index - 2
    let to = index + 2

    while (from > 0 && source[from - 1] !== ' ') from -= 1

    while (to < source.length - 2 && source[to + 1] !== ' ') to += 1

    spans.push([from - 1, to + 1])
  }

  for (const [position, index] of indexes.entries()) {
    if (source[index] !== '<' || !/[A-Za-z/>]/.test(source[index + 1] ?? '') || inCode(index)) {
      continue
    }

    let depth = 0

    for (const close of indexes.slice(position + 1)) {
      if (source[close] === '{') depth += 1
      else if (source[close] === '}') depth -= 1
      else if (source[close] === '>' && depth === 0 && source[close - 1] !== '=') {
        spans.push([index, close])

        break
      }
    }
  }

  for (const [position, index] of indexes.entries()) {
    if (source[index] !== '(' || !/\w/.test(source[index - 1] ?? '') || inCode(index)) continue

    let depth = 0

    for (const close of indexes.slice(position)) {
      if (source[close] === '(') depth += 1
      else if (source[close] === ')') depth -= 1

      if (depth === 0) {
        spans.push([index, close])

        break
      }
    }
  }

  return spans
}

/**
 * Whether a part's text has a word of its own: a letter or digit outside its `${…}`. A part that is
 * only an interpolation (`${names}.`) or punctuation (`} }`) reads as a stray end of the one
 * before.
 */
const hasWords = body => {
  let text = ''
  let depth = 0

  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === '$' && body[index + 1] === '{' && body[index - 1] !== '\\') {
      depth += 1
      index += 1

      continue
    }

    if (depth > 0) {
      if (body[index] === '{') depth += 1
      else if (body[index] === '}') depth -= 1

      continue
    }

    text += body[index]
  }

  return /[\p{L}\p{N}]/u.test(text)
}

// A part that is one word this short reads as an orphan, at most a quarter of the width: the part
// before gives it words.
const orphanLength = 20

/**
 * The parts of `source` (a one-line string or template literal) split at spaces in `ranges` (the
 * offsets of its text, quasis only), each part's source at most `maxWidth` where a split allows
 * it; undefined when no space can split it.
 */
export const splitStringSource = (source, ranges, maxWidth) => {
  const open = source[0]
  const close = source.at(-1)

  const textStart = ranges[0]?.start ?? 1
  const textEnd = ranges.at(-1)?.end ?? source.length - 1

  // A split needs text on both sides: a leading or trailing space would leave an empty part.
  const between = index =>
    source.slice(textStart, index).trim() !== '' && source.slice(index + 1, textEnd).trim() !== ''

  const held = heldSpans(source, ranges, maxWidth)
  const isHeld = index => held.some(([from, to]) => index > from && index < to)

  const spaces = ranges.flatMap(({ start, end }) => {
    const found = []

    for (let index = start; index < end; index += 1) {
      if (
        unescapedSpace(source, index) &&
        between(index) &&
        !startsLine(source, index) &&
        !isHeld(index)
      ) {
        found.push(index)
      }
    }

    return found
  })

  // Each split's space, in order; part `n` runs from the space before it (or the opening quote).
  const splits = []
  let start = 1

  // A part runs from `start` to a space; its source adds two delimiters.
  const width = space => space - start + 2

  while (width(source.length - 1) > maxWidth) {
    const ahead = spaces.filter(space => space > start)

    const fitting = ahead.filter(space => width(space) <= maxWidth)

    const sentence = fitting.findLast(
      space => endsSentence(source.slice(start, space)) && width(space) >= sentenceShare * maxWidth
    )

    const split = sentence ?? fitting.at(-1)

    // A word longer than the width: no split fits it, so none is made.
    if (split === undefined) return undefined

    splits.push(split)
    start = split + 1
  }

  if (splits.length === 0) return undefined

  // An orphan last part takes words from the part before, while the part before keeps one.
  const isOrphan = (from, to) =>
    to - from < Math.min(orphanLength, maxWidth / 4) &&
    !spaces.some(space => space > from && space < to)

  while (isOrphan(splits.at(-1) + 1, source.length - 1)) {
    const last = splits.at(-1)
    const previousStart = splits.length > 1 ? splits.at(-2) + 1 : 1
    const earlier = spaces.findLast(space => space > previousStart && space < last)

    if (earlier === undefined || source.length - 1 - earlier + 1 > maxWidth) return undefined

    splits[splits.length - 1] = earlier
  }

  // The words it gave may leave the part before alone in turn: then no split.
  if (splits.length > 1 && isOrphan(splits.at(-2) + 1, splits.at(-1))) return undefined

  // A first part as short gives its split up when the merged part still fits; else no split.
  if (isOrphan(1, splits[0])) {
    if (splits.length < 2 || splits[1] - 1 + 2 > maxWidth) return undefined

    splits.shift()
  }

  // No part may fit on the line before it: two that fit together are one part (a sentence end
  // taken early can leave a short last part).
  for (let index = splits.length - 1; index >= 0; index -= 1) {
    const from = index === 0 ? 1 : splits[index - 1] + 1
    const to = index === splits.length - 1 ? source.length - 1 : splits[index + 1]

    if (to - from + 2 <= maxWidth) splits.splice(index, 1)
  }

  // No part may be without text of its own (only an interpolation, or punctuation): it joins the
  // part before it when the two fit together, or takes words from it, or joins the part after;
  // else no split.
  const bodyOf = index =>
    source.slice(index === 0 ? 1 : splits[index - 1] + 1, splits[index] ?? source.length - 1)

  for (let index = 0; index <= splits.length;) {
    if (hasWords(bodyOf(index))) {
      index += 1

      continue
    }

    const from = index === 0 ? 1 : splits[index - 1] + 1
    const to = splits[index] ?? source.length - 1
    const before = index > 0 ? (index === 1 ? 1 : splits[index - 2] + 1) : undefined
    const after = index < splits.length ? (splits[index + 1] ?? source.length - 1) : undefined

    // Else it takes words from the part before, while that part keeps a word of its own and the
    // two still fit.
    const earlier =
      before === undefined
        ? undefined
        : spaces.findLast(
            space =>
              space > before && space < splits[index - 1] && hasWords(source.slice(before, space))
          )

    if (before !== undefined && to - before + 2 <= maxWidth) {
      splits.splice(index - 1, 1)
      index -= 1
    } else if (earlier !== undefined && to - earlier + 1 <= maxWidth) {
      splits[index - 1] = earlier
    } else if (after !== undefined && after - from + 2 <= maxWidth) {
      splits.splice(index, 1)
    } else {
      return undefined
    }
  }

  if (splits.length === 0) return undefined

  const starts = [1, ...splits.map(split => split + 1)]
  const ends = [...splits, source.length - 1]

  return starts.map((from, index) => partSource(open, source.slice(from, ends[index]), close))
}

/**
 * The words of a literal's source, as the splitter sees them: split at unescaped spaces, never
 * inside a `${…}` or a held span, nor in the spaces after a newline.
 */
const wordsOf = (source, maxWidth) => {
  const held = heldSpans(source, [{ start: 1, end: source.length - 1 }], maxWidth)
  const words = []
  let word = ''
  let depth = 0

  for (let index = 1; index < source.length - 1; index += 1) {
    const character = source[index]

    if (character === '\\') {
      word += source.slice(index, index + 2)
      index += 1

      continue
    }

    if (character === '$' && source[index + 1] === '{') depth += 1
    else if (character === '}' && depth > 0) depth -= 1

    const splits =
      character === ' ' &&
      depth === 0 &&
      !startsLine(source, index) &&
      !held.some(([from, to]) => index > from && index < to)

    if (splits) {
      if (word !== '') words.push(word)

      word = ''

      continue
    }

    word += character
  }

  return word === '' ? words : [...words, word]
}

// A list element alone on its line: its indent, its literal's body, and a comma after it or not.
const elementLine = /^(\s*)(['"`])(.*)\2,?$/

/**
 * The indexes of a list's ragged parts. `lines` are the element lines of a list joined with `' '`,
 * each one string or template literal; a part is ragged when its line could still take the next
 * part's first word, as the splitter would have filled it. Two exceptions are the splitter's own: a
 * part that ends a sentence (`.`, `!` or `?`) in the last 30% of its width, and a part whose next
 * word would leave the part after it one short word, or no word of its own at all.
 */
export const raggedParts = (lines, maxWidth) =>
  lines.flatMap((line, index) => {
    const current = elementLine.exec(line)
    const next = elementLine.exec(lines[index + 1] ?? '')

    if (current === null || next === null) return []

    const room = maxWidth - line.length
    const nextWidth = maxWidth - next[1].length - 1
    const [first = '', ...rest] = wordsOf(`${next[2]}${next[3]}${next[2]}`, nextWidth)

    if (first.length + 1 > room) return []

    // The whole next part fits after this one: they are one part.
    if (next[3].length + 1 <= room) return [index]

    const partWidth = maxWidth - current[1].length - 1
    const body = current[3]

    if (endsSentence(body) && body.length + 2 >= sentenceShare * partWidth) {
      return []
    }

    if (rest.length === 1 && rest[0].length < Math.min(orphanLength, partWidth / 4)) return []

    // Its next word cannot move up: the part it leaves would have no text of its own.
    if (!hasWords(rest.join(' '))) return []

    return [index]
  })

/** The indexes of a list's parts with no text of their own (`hasWords`), each line one part. */
export const bareParts = lines =>
  lines.flatMap((line, index) => {
    const element = elementLine.exec(line)

    return element !== null && !hasWords(element[3]) ? [index] : []
  })
