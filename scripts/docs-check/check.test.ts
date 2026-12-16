import { describe, expect, it } from 'vitest'
import { docsProblems, namedPaths, renderDocsProblems, widthProblems } from './check.ts'

const long = `${'word '.repeat(20)}end`

describe('widthProblems', () => {
  it('reports prose past 100 characters, not code, tables, headings or one long token', () => {
    const text = [
      long,
      '```',
      long,
      '```',
      `| ${long} |`,
      `## ${long}`,
      `\`${'x'.repeat(120)}\``,
      'short'
    ].join('\n')

    expect(widthProblems('a.md', text)).toEqual([
      { file: 'a.md', line: 1, message: '103 characters, past 100: wrap the paragraph' }
    ])
  })

  it('counts characters, not bytes', () => {
    expect(widthProblems('a.md', `${'é '.repeat(50)}`)).toEqual([])
  })
})

describe('namedPaths', () => {
  it('reads paths in backtick spans, not patterns, placeholders, URLs, flags or commands', () => {
    const text = [
      'See `src/main.ts`, `docs/adr/`, `AGENTS.md` and `package.json`.',
      'Not `src/**/*.ts`, `<repo>/x.md`, `https://x.y/a.md`, `--fix`, `bun run tsc`, `a=b.ts`.',
      'Nor `./relative.md`, `~/.config/mq/config.json`, `${HOME}/x.md` or `acme/web:cli/a.ts`.',
      '```',
      '`src/in-code.ts`',
      '```'
    ].join('\n')

    expect(namedPaths(text)).toEqual([
      { line: 1, path: 'src/main.ts' },
      { line: 1, path: 'docs/adr/' },
      { line: 1, path: 'AGENTS.md' },
      { line: 1, path: 'package.json' }
    ])
  })
})

describe('docsProblems', () => {
  const exists = (path: string) => ['src/main.ts', 'docs/adr/0001-x.md'].includes(path)

  it('reports a named path that exists neither from the root nor beside the file', () => {
    const text = 'See `src/main.ts`, `0001-x.md` and `src/gone.ts`.'

    expect(docsProblems('docs/adr/README.md', text, exists)).toEqual([
      { file: 'docs/adr/README.md', line: 1, message: '`src/gone.ts` names no file or folder' }
    ])
  })

  it('checks only the width of a plan, which names files still to come', () => {
    expect(docsProblems('plans/next.md', 'Will add `src/gone.ts`.', exists)).toEqual([])
  })
})

describe('renderDocsProblems', () => {
  it('says all is well, or lists each problem', () => {
    expect(renderDocsProblems(3, [])).toBe(
      'docs:check: 3 Markdown files: prose fits the width and every named path exists.'
    )
    expect(renderDocsProblems(3, [{ file: 'a.md', line: 2, message: 'm' }])).toBe(
      'docs:check: 1 problems in 3 Markdown files:\n  a.md:2  m'
    )
  })
})
