import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { bareParts, raggedParts, splitStringSource } from './string-split.js'

// The value a literal's source evaluates to, with `a` and `b` bound for templates.
const value = source => runInNewContext(source, { a: 'A', b: 'B b' })

const joined = parts => parts.map(value).join(' ')

// A plain string literal may split anywhere between its quotes.
const plain = (source, maxWidth) =>
  splitStringSource(source, [{ start: 1, end: source.length - 1 }], maxWidth)

const words = count => Array.from({ length: count }, (_, index) => `w${index}`).join(' ')

describe('splitStringSource', () => {
  it('fills each part to the width, as its siblings do; the parts join to the original', () => {
    const source = "'First sentence here. Second sentence that runs on. Third one.'"
    const parts = plain(source, 40)

    expect(parts).toEqual(["'First sentence here. Second sentence'", "'that runs on. Third one.'"])
    expect(joined(parts)).toBe(value(source))
  })

  it('ends a part at a sentence when one falls in the last 30% of the width', () => {
    const source = "'First sentence here. Second sentence that runs on. Third one.'"

    expect(plain(source, 54)).toEqual([
      "'First sentence here. Second sentence that runs on.'",
      "'Third one.'"
    ])
  })

  it('takes a colon or semicolon for no sentence end, so no part is a stub', () => {
    const source = "'Only with format metadata: header names to return, such as From'"

    expect(plain(source, 40)).toEqual([
      "'Only with format metadata: header'",
      "'names to return, such as From'"
    ])
  })

  it('falls back to the last word boundary that fits when no sentence ends in time', () => {
    const source = `'${words(30)}'`
    const parts = plain(source, 30)

    expect(parts.every(part => part.length <= 30)).toBe(true)
    expect(parts.length).toBeGreaterThan(1)
    expect(joined(parts)).toBe(value(source))
  })

  it('never splits at an escaped space, and does after an escaped backslash', () => {
    expect(plain("'aaaa\\ bbbb'", 8)).toBeUndefined()

    const parts = plain("'aaaa\\\\ bbbb'", 8)

    expect(parts).toEqual(["'aaaa\\\\'", "'bbbb'"])
    expect(joined(parts)).toBe(value("'aaaa\\\\ bbbb'"))
  })

  it('never splits at a leading or trailing space, which would leave an empty part', () => {
    expect(plain(`' ${'x'.repeat(40)} '`, 20)).toBeUndefined()
    expect(plain(`'  ${'x'.repeat(40)}'`, 20)).toBeUndefined()
  })

  it('keeps double quotes, and leaves a literal with nowhere to split alone', () => {
    expect(plain('"one two"', 6)).toEqual(['"one"', '"two"'])
    expect(plain("'unsplittable'", 5)).toBeUndefined()
  })

  it('splits a template only in its text, never inside an interpolation', () => {
    const source = '`Retry ${a} times. Then ${b ? b : a} read the record. Done.`'

    const ranges = [
      { start: 1, end: 7 },
      { start: 11, end: 24 },
      { start: 36, end: source.length - 1 }
    ]

    const parts = splitStringSource(source, ranges, 40)

    expect(parts).toEqual(['`Retry ${a} times. Then ${b ? b : a}`', "'read the record. Done.'"])
    expect(joined(parts)).toBe(value(source))
  })

  it('makes a template part with no interpolation a quoted string, unless it holds a quote', () => {
    const source = "`It's one part. And ${a} another.`"

    const parts = splitStringSource(
      source,
      [
        { start: 1, end: 20 },
        { start: 24, end: source.length - 1 }
      ],
      20
    )

    expect(parts).toEqual(["`It's one part.`", '`And ${a} another.`'])
    expect(joined(parts)).toBe(value(source))
  })

  it('never splits at a space starting a line of the value: a header fold, code indent', () => {
    expect(plain("'one two three four\\r\\n folded'", 25)).toEqual([
      "'one two three'",
      "'four\\r\\n folded'"
    ])
    // The indent after a newline stays whole in its part: no part starts with a space.
    const indented = plain("'one two three\\n  indented more words'", 21) ?? []

    expect(indented.some(part => /^'\s/.test(part))).toBe(false)
    expect(joined(indented)).toBe(value("'one two three\\n  indented more words'"))
  })

  it('leaves no part a lone short word: the last one takes words from the one before', () => {
    const source = "'aaa bbb ccc ddd eee fff ggg hhh iii'"

    expect(plain(source, 33)).toEqual(["'aaa bbb ccc ddd eee fff ggg'", "'hhh iii'"])
    expect(joined(plain(source, 33))).toBe(value(source))
  })

  it('makes no split a part could not fit: a word longer than the width', () => {
    expect(plain(`'a ${'x'.repeat(50)} yy'`, 30)).toBeUndefined()
  })

  it('joins back to the value with runs of spaces, tabs, escapes, astral characters', () => {
    const sources = [
      "'a  b   c d e f g h i j k l m'",
      "'aaa\\t bbb \\nccc ddd eee fff'",
      "'aaaa\\u0020bbbb cccc dddd eeee'",
      "'𝒜𝒜𝒜 bbb 😀😀 ccc ddd eee fff'",
      "'it\\'s one \\\\ two three four'"
    ]

    for (const source of sources) {
      for (let width = 8; width <= 30; width += 1) {
        const parts = plain(source, width)

        if (parts !== undefined) expect(joined(parts)).toBe(value(source))
      }
    }
  })

  it('joins a template back with an escaped backtick and an escaped interpolation', () => {
    const source = '`a \\` b \\${c} d ${a} e f g h i j`'
    const interpolation = source.indexOf('${a}')

    const ranges = [
      { start: 1, end: interpolation },
      { start: interpolation + 4, end: source.length - 1 }
    ]

    for (let width = 8; width <= 30; width += 1) {
      const parts = splitStringSource(source, ranges, width)

      if (parts !== undefined) expect(joined(parts)).toBe(value(source))
    }
  })

  it('gives up when the word it gives the last part leaves the part before it alone', () => {
    // `ccccc` would be alone; `b…` joins it, and the middle part `aaaaaaaaa` would be alone.
    expect(plain(`'${'x'.repeat(36)} aaaaaaaaa ${'b'.repeat(25)} ccccc'`, 40)).toBeUndefined()
  })

  // Whether a part's text leaves a code span or an inline call's parentheses open.
  const opensHeld = part => {
    const text = value(part)
    let depth = 0

    for (const [index, character] of [...text].entries()) {
      if (character === '(' && /\w/.test(text[index - 1] ?? '')) depth += 1
      else if (character === ')' && depth > 0) depth -= 1
    }

    return (text.split('`').length - 1) % 2 === 1 || depth > 0
  }

  it('never splits inside a code span, plain or escaped in a template', () => {
    const source = "'Pass the ref as `ref` and read `context.newPage()` before you click it again.'"
    const parts = plain(source, 46)

    expect(parts).toEqual([
      "'Pass the ref as `ref` and read'",
      "'`context.newPage()` before you click'",
      "'it again.'"
    ])

    const template = '`Read ${a} as \\`await ref(e3) in the tab\\` from the tab, then act on it.`'
    const interpolation = template.indexOf('${')

    const templateParts = splitStringSource(
      template,
      [
        { start: 1, end: interpolation },
        { start: interpolation + 4, end: template.length - 1 }
      ],
      30
    )

    expect(templateParts).toBeDefined()
    expect(templateParts?.some(opensHeld)).toBe(false)
    expect(joined(templateParts ?? [])).toBe(value(template))
  })

  it('never splits inside an HTML or JSX tag, an arrow in its braces included', () => {
    const source = [
      '\'Mark the pick with <tr mark="Recommended" class="pick"> and give each item one',
      '<Tile onPick={item => item} title="A" /> here.\''
    ].join(' ')

    const parts = plain(source, 50)

    expect(parts).toBeDefined()

    for (const part of parts ?? []) {
      const text = value(part)

      expect(text.split('<').length, part).toBe(text.split(/(?<!=)>/).length)
    }

    expect(joined(parts ?? [])).toBe(value(source))

    // A `<` with a space after it is a comparison, not a tag.
    expect(plain("'one two < three four five six'", 14)).toEqual([
      "'one two <'",
      "'three four'",
      "'five six'"
    ])
  })

  it('never splits a path joined by arrows, as Settings → Integrations → Google', () => {
    const source =
      "'Reconnect the account that lost access in Settings → Integrations → Google today.'"

    const parts = plain(source, 53)

    expect(parts).toEqual([
      "'Reconnect the account that lost access in'",
      "'Settings → Integrations → Google today.'"
    ])
    expect(raggedParts(["    'Reconnect them in',", "    'Settings → Integrations.'"], 34)).toEqual(
      []
    )
  })

  it('leaves no part that is only an interpolation, nor one with no word at all', () => {
    const template = '`Several accounts need reconnecting in Settings, pass one of: ${a} ${b}`'
    const interpolations = [...template.matchAll(/\$\{[^}]*\}/g)].map(match => match.index)

    const parts = splitStringSource(
      template,
      [
        { start: 1, end: interpolations[0] },
        { start: interpolations[0] + 4, end: interpolations[1] },
        { start: interpolations[1] + 4, end: template.length - 1 }
      ],
      62
    )

    expect(parts).toBeDefined()
    expect(parts?.some(part => !/[\p{L}\p{N}]/u.test(part.replace(/\$\{[^}]*\}/g, '')))).toBe(false)
    expect(joined(parts ?? [])).toBe(value(template))
  })

  it('takes words for a bare part only while the part before keeps a word of its own', () => {
    const template = '`${a} ${b} word ${b}`'
    const starts = [...template.matchAll(/\$\{[^}]*\}/g)].map(match => match.index)

    const ranges = [
      { start: 1, end: starts[0] },
      ...starts.map((start, index) => ({
        start: start + 4,
        end: starts[index + 1] ?? template.length - 1
      }))
    ]

    const parts = splitStringSource(template, ranges, 16)

    // Taking `word` for the bare `${b}` would leave `${a} ${b}` bare in turn: no split instead.
    expect(parts).toBeUndefined()
  })

  it('never splits inside a bracket pair that fits a part: [min, max], { topLeft? }', () => {
    const source =
      "'xRange: [min, max]; yRange: [min, max]; quadrants?: { topLeft?; topRight? } (≤ 32)'"

    const parts = plain(source, 30)

    for (const part of parts ?? []) {
      const text = value(part)

      expect(text.split('[').length, part).toBe(text.split(']').length)
      expect(text.split('{').length, part).toBe(text.split('}').length)
    }

    expect(joined(parts ?? [])).toBe(value(source))

    // A pair longer than a part is not held: the type signature around them still splits.
    expect(plain(`'{ data: { ${words(20)} } }'`, 40)?.length).toBeGreaterThan(1)
  })

  it('takes no abbreviation for a sentence end: e.g., i.e.', () => {
    for (const abbreviation of ['e.g.', 'i.e.']) {
      const source = [
        `'Use a short label for each row in the table, ${abbreviation} the name of the plan or the`,
        "person who owns it.'"
      ].join(' ')

      const parts = plain(source, 60)

      expect(parts?.[0], abbreviation).not.toMatch(/(?:e\.g|i\.e)\.'$/)
      expect(joined(parts ?? [])).toBe(value(source))
    }
  })

  it("never splits inside an inline call's parentheses, and does inside prose ones", () => {
    const call =
      "'Read it with gmail_get_attachment({ messageId: message.id, partId }) and then stop.'"

    const callParts = plain(call, 60)

    expect(callParts).toEqual([
      "'Read it with'",
      "'gmail_get_attachment({ messageId: message.id, partId })'",
      "'and then stop.'"
    ])
    expect(joined(callParts ?? [])).toBe(value(call))

    const prose = "'Use a point (a canvas, a map, a control the snapshot misses) instead of it.'"

    expect(plain(prose, 40)?.[0]).toBe("'Use a point (a canvas, a map, a'")
  })

  it('never leaves the first part a lone short word either', () => {
    // `Bearer` would end the first part, and taking the next word would overrun the width.
    expect(plain(`'Bearer ${'x'.repeat(25)} zz yy ww'`, 30)).toBeUndefined()
    expect(plain(`'Bearer two ${'x'.repeat(20)} zz yy ww'`, 30)?.[0]).toBe("'Bearer two'")
  })
})

describe('raggedParts', () => {
  // A list's element lines at a 4-space indent, each a part of a list joined with ' '.
  const list = (...bodies) =>
    bodies.map((body, index) => `    ${body}${index < bodies.length - 1 ? ',' : ''}`)

  it('finds a part whose line could still take the first word of the next part', () => {
    const lines = list(
      `'${'w'.repeat(70)} click the'`,
      `'frame of the page, and on ${'z'.repeat(60)}'`,
      `'${'u'.repeat(90)}'`
    )

    // The first line has room for `frame`; the second cannot take a 90-character word.
    expect(raggedParts(lines, 100)).toEqual([0])
  })

  it('finds a short part between two long ones, and a template one across `${…}`', () => {
    const lines = list(
      `'${'a '.repeat(44)}ends'`,
      "'click a'",
      `'point instead: ${'b '.repeat(37)}b'`,
      '`succeeded, ${summary.failed}`',
      '`failed, ${summary.unknown} unknown, and the rest of a long enough line of text here ok`'
    )

    expect(raggedParts(lines, 100)).toEqual([1, 3])
  })

  it('allows what the splitter allows: a late sentence end, or a word left to orphan', () => {
    const lines = list(
      // A sentence ends in the last 30% of the width: the next one starts on a new line.
      `'${'s'.repeat(70)} ends here.'`,
      "'Next sentence starts here and runs on to the end of the line, long enough to stop now.'",
      // Taking `right` would leave `here,` alone on its line.
      "'right here,'",
      `'${'t'.repeat(92)}'`
    )

    expect(raggedParts(lines, 100)).toEqual([])
  })

  it('finds an early sentence end, and a part the next one would fit after whole', () => {
    expect(raggedParts(list("'Short sentence.'", `'${'x '.repeat(44)}x'`), 100)).toEqual([0])
    expect(raggedParts(list(`'${'y'.repeat(60)}'`, "'then try again.'"), 100)).toEqual([0])
  })

  it('reads a code span, an inline call and the spaces after a newline as one word', () => {
    // Each next part starts with something the splitter cannot break: its first plain word would
    // fit the room left (9), the whole of it would not.
    for (const next of [
      "'`await ref(e3)` gives the element, and the rest of this line runs long enough.'",
      "'get({ id, part }) reads it, and the rest of this line runs on long enough.'",
      "'\\n        indented code that runs on to the end of the line, long enough.'"
    ]) {
      expect(raggedParts(list(`'${'q'.repeat(84)}'`, next), 100), next).toEqual([])
    }
  })

  it('takes no abbreviation for a sentence end, so a part ending at one is ragged', () => {
    expect(
      raggedParts(
        list(
          `'${'k'.repeat(70)} for e.g.'`,
          "'the next part runs on and on to fill its line, long enough to stop it here.'"
        ),
        100
      )
    ).toEqual([0])
  })

  it('finds a part that is only an interpolation, or has no word at all', () => {
    expect(
      bareParts(
        list(
          '`Several Google accounts are connected; pass account with one of:`',
          "`${available.join(', ')}.`",
          "'} }'",
          '`${count} done`'
        )
      )
    ).toEqual([1, 2])
  })

  it('allows a part that could take a word whose move would leave the next part bare', () => {
    expect(
      raggedParts(
        list(
          "'That email file type cannot be attached from this composer. Supported'",
          '`types: ${emailComposerAttachmentTypesLabel}.`'
        ),
        100
      )
    ).toEqual([])
  })
})
