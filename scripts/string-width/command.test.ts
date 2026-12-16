import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import {
  countsFromOxlintJson,
  fixFiles,
  renderFixOutcome,
  StringWidthLint,
  type StringWidthLintService
} from './command.ts'

const finding = (filename: string) => ({
  filename,
  code: 'local(max-string-width)',
  message: 'Line is 120 characters, over the 100-character width, because of a string …'
})

describe('countsFromOxlintJson', () => {
  it.effect('counts each file’s long strings, and nothing the rule says about a pin', () =>
    Effect.gen(function* () {
      const output = JSON.stringify({
        diagnostics: [
          finding('src/a.ts'),
          finding('src/a.ts'),
          finding('src/b.ts'),
          { ...finding('src/c.ts'), message: 'This file has 1 long `d` data lines where …' },
          { ...finding('src/d.ts'), code: 'local(max-comment-width)' }
        ]
      })

      expect(yield* countsFromOxlintJson(output)).toEqual(
        new Map([
          ['src/a.ts', 2],
          ['src/b.ts', 1]
        ])
      )
    })
  )

  it.effect('fails typed on output that is not Oxlint’s JSON', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(countsFromOxlintJson('not json'))

      expect(error._tag).toBe('StringWidthLintError')
    })
  )
})

/** A lint whose counts follow `counts` call by call, recording what it was asked to do. */
const fakeLint = (
  counts: ReadonlyArray<ReadonlyMap<string, number>>,
  calls: Array<string> = []
): StringWidthLintService => {
  let call = 0

  return {
    counts: paths =>
      Effect.sync(() => {
        calls.push(`counts ${paths.join(' ')}`)
        call += 1

        return counts[Math.min(call, counts.length) - 1] ?? new Map()
      }),
    fix: paths => Effect.sync(() => void calls.push(`fix ${paths.join(' ')}`)),
    format: paths => Effect.sync(() => void calls.push(`format ${paths.join(' ')}`))
  }
}

const provideLint = (lint: StringWidthLintService) =>
  Effect.provide(Layer.succeed(StringWidthLint)(lint))

describe('fixFiles', () => {
  it.effect('fixes, formats and counts again while the count falls, three passes at most', () =>
    Effect.gen(function* () {
      const calls: Array<string> = []

      const counts = [
        new Map([['a.ts', 5]]),
        new Map([['a.ts', 2]]),
        new Map([['a.ts', 1]]),
        new Map([['a.ts', 1]])
      ]

      const outcome = yield* fixFiles(['a.ts']).pipe(provideLint(fakeLint(counts, calls)))

      expect(outcome).toEqual({ before: counts[0], after: counts[3], passes: 3 })
      expect(calls).toEqual([
        'counts a.ts',
        ...['fix a.ts', 'format a.ts', 'counts a.ts'],
        ...['fix a.ts', 'format a.ts', 'counts a.ts'],
        ...['fix a.ts', 'format a.ts', 'counts a.ts']
      ])
    })
  )

  it.effect('stops after a pass that fixes nothing', () =>
    Effect.gen(function* () {
      const counts = [new Map([['a.ts', 2]]), new Map([['a.ts', 1]]), new Map([['a.ts', 1]])]

      const outcome = yield* fixFiles(['a.ts']).pipe(provideLint(fakeLint(counts)))

      expect(outcome.passes).toBe(2)
    })
  )
})

describe('renderFixOutcome', () => {
  it('says what each file held before and after, and what is left for a person', () => {
    expect(
      renderFixOutcome({
        before: new Map([
          ['a.ts', 5],
          ['b.ts', 2]
        ]),
        after: new Map([['b.ts', 1]]),
        passes: 2
      })
    ).toBe(
      [
        'string-width --fix: 7 long strings in 2 files, 1 left after 2 passes:',
        '  a.ts  5 -> 0',
        '  b.ts  2 -> 1',
        'What is left needs a person: test titles, sql templates, templates over several',
        'lines, literal-typed strings, tagged templates, and strings it leaves: one bound',
        'alone to a const (split it by hand once nothing reads its literal type), a statement',
        'start, an interpolation, a concatenation, a split that would not fit. Shorten each or',
        'split it by hand, or put data on the data list with its reason.'
      ].join('\n')
    )
  })
})
