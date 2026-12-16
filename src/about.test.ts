import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { about } from './about.ts'

const opening = (file: string) => {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

  // The first paragraph after the title, its lines joined.
  return (text.split('\n\n')[1] ?? '').replaceAll('\n', ' ')
}

describe('about', () => {
  it('is how README.md and AGENTS.md open, word for word', () => {
    expect(opening('README.md')).toBe(about)
    expect(opening('AGENTS.md')).toBe(about)
  })
})
