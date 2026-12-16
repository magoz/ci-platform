// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { fixFiles } from './command.ts'
import { StringWidthLintLive } from './live.ts'

const source = [
  'declare const it: (title: string, body: () => void) => void',
  '',
  'export const read = () => {',
  '  const before = 1',
  '  const failure = new Error(',
  [
    "    'A message that runs past the width of the line. A message is split at a sentence",
    "boundary, as it is here.'"
  ].join(' '),
  '  )',
  '',
  '  return [before, failure]',
  '}',
  '',
  [
    "it('a test title that runs past the width, which the fixer leaves for a person to",
    "shorten', () => {})"
  ].join(' '),
  ''
].join('\n')

describe('StringWidthLintLive', () => {
  it.live(
    'splits a long message with the rule, lays it out with Oxfmt, and leaves the title',
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'string-width-'))),
        directory =>
          Effect.gen(function* () {
            const file = join(directory, 'strings.ts')

            yield* Effect.promise(() => writeFile(file, source))

            const outcome = yield* fixFiles([file]).pipe(
              Effect.provide(StringWidthLintLive.pipe(Layer.provide(BunServices.layer)))
            )

            expect(outcome.before.get(file)).toBe(2)
            expect(outcome.after.get(file)).toBe(1)
            const fixed = yield* Effect.promise(() => readFile(file, 'utf8'))

            // The split statement now spans lines, so the spacing rule's fix sets it apart.
            expect(fixed).toContain('  const before = 1\n\n  const failure = new Error(\n    [\n')
            expect(fixed).toMatch(
              /\n {6}'A message that runs past the width[^\n]*',\n {6}'[^\n]*here\.'\n {4}\]\.join\(' '\)\n/
            )
          }),
        directory => Effect.promise(() => rm(directory, { recursive: true, force: true }))
      ),
    120_000
  )
})
