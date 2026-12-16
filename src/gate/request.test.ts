import { assert, describe, expect, it } from 'vitest'
import { Option } from 'effect'
import { mergeMessage, mergeTitle, reviewDescription } from './request.ts'

describe('reviewDescription', () => {
  it('keeps a short one, cuts a long one to 140 characters (never inside one)', () => {
    expect(reviewDescription('pr-reviewer: passed')).toEqual(
      Option.some({ text: 'pr-reviewer: passed', cut: false })
    )

    const long = reviewDescription(`pr-reviewer: ${'é€'.repeat(80)}`)

    assert(Option.isSome(long), 'a long description is cut, not refused')
    expect([...long.value.text].length).toBe(140)
    expect(long.value.cut).toBe(true)
  })

  it('refuses a blank one, and one with a control character (a newline, a tab)', () => {
    expect(['', '   ', 'two\nlines', 'a\ttab'].map(reviewDescription)).toEqual([
      Option.none(),
      Option.none(),
      Option.none(),
      Option.none()
    ])
  })
})

describe('mergeMessage', () => {
  it('takes the first paragraph past headings and blank lines, then the trailer', () => {
    expect(mergeMessage('## Why\n\nIt does a thing,\nwell.\n\nMore.', 'Gate-Run', 7)).toBe(
      'It does a thing,\nwell.\n\nGate-Run: 7'
    )
    expect(mergeMessage('\r\nFirst.\r\n# Heading\r\nNot this.', 'Gate-Run', 7)).toBe(
      'First.\n\nGate-Run: 7'
    )
  })

  it('is the trailer alone for an empty body, and cuts a long paragraph by characters', () => {
    expect(mergeMessage(null, 'Gate-Run', 7)).toBe('Gate-Run: 7')
    expect(mergeMessage('## Only a heading', 'Gate-Run', 7)).toBe('Gate-Run: 7')

    const [summary] = mergeMessage('€'.repeat(2000), 'Gate-Run', 7).split('\n\n')

    expect([...(summary ?? '')].length).toBe(1500)
  })
})

describe('mergeTitle', () => {
  it('is the title and the number, as GitHub writes a squash', () => {
    expect(mergeTitle('Do a thing', 5)).toBe('Do a thing (#5)')
  })
})
