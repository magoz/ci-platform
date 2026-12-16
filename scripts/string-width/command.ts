import { Context, Effect, Schema } from 'effect'

export class StringWidthLintError extends Schema.TaggedError<StringWidthLintError>()(
  'StringWidthLintError',
  { message: Schema.String }
) {}

type Paths = ReadonlyArray<string>

export type StringWidthLintService = {
  /** Each file's long strings under `paths`. */
  readonly counts: (
    paths: Paths
  ) => Effect.Effect<ReadonlyMap<string, number>, StringWidthLintError>
  /** Applies the rule's splits to the files (`local/max-string-width` with `fix`). */
  readonly fix: (paths: Paths) => Effect.Effect<void, StringWidthLintError>
  /** Formats the files with Oxfmt, which lays the split parts out. */
  readonly format: (paths: Paths) => Effect.Effect<void, StringWidthLintError>
}

export class StringWidthLint extends Context.Service<StringWidthLint, StringWidthLintService>()(
  '@merge-queue/StringWidthLint'
) {}

const OxlintOutput = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({ filename: Schema.String, code: Schema.String, message: Schema.String })
  )
})

// The rule's finding, as against its note on a data pin.
const isFinding = (diagnostic: { readonly code: string; readonly message: string }) =>
  diagnostic.code === 'local(max-string-width)' &&
  diagnostic.message.includes('over the 100-character width')

/** Each file's count of `local/max-string-width` findings in Oxlint's `--format json` output. */
export const countsFromOxlintJson = (output: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(OxlintOutput))(output).pipe(
    Effect.mapBoth({
      onFailure: () => new StringWidthLintError({ message: 'Oxlint printed no JSON report' }),
      onSuccess: ({ diagnostics }) => {
        const counts = new Map<string, number>()

        for (const diagnostic of diagnostics.filter(isFinding)) {
          counts.set(diagnostic.filename, (counts.get(diagnostic.filename) ?? 0) + 1)
        }

        return counts satisfies ReadonlyMap<string, number>
      }
    })
  )

export type FixOutcome = {
  readonly before: ReadonlyMap<string, number>
  readonly after: ReadonlyMap<string, number>
  readonly passes: number
}

// A part Oxfmt lays out deeper than the fix assumed can still run past the width, so the fix runs
// again on what is left; three passes settle every layout seen.
const maxPasses = 3

const total = (counts: ReadonlyMap<string, number>) =>
  [...counts.values()].reduce((sum, count) => sum + count, 0)

/**
 * `bun run string-width --fix <file>...`: splits each long string the rule can (`string-split.js`),
 * formats the files, and counts again, while the count falls.
 */
export const fixFiles = (paths: Paths) =>
  Effect.gen(function* () {
    const lint = yield* StringWidthLint
    const before = yield* lint.counts(paths)
    let after = before
    let passes = 0

    while (passes < maxPasses) {
      yield* lint.fix(paths)
      yield* lint.format(paths)

      const next = yield* lint.counts(paths)

      passes += 1

      const progressed = total(next) < total(after)

      after = next

      if (!progressed) break
    }

    return { before, after, passes } satisfies FixOutcome
  })

export const renderFixOutcome = ({ before, after, passes }: FixOutcome) =>
  [
    `string-width --fix: ${total(before)} long strings in ${before.size} files, ${total(after)} ` +
      `left after ${passes} passes:`,
    ...[...before].map(([file, count]) => `  ${file}  ${count} -> ${after.get(file) ?? 0}`),
    'What is left needs a person: test titles, sql templates, templates over several',
    'lines, literal-typed strings, tagged templates, and strings it leaves: one bound',
    'alone to a const (split it by hand once nothing reads its literal type), a statement',
    'start, an interpolation, a concatenation, a split that would not fit. Shorten each or',
    'split it by hand, or put data on the data list with its reason.'
  ].join('\n')
