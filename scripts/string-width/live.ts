import { fileURLToPath } from 'node:url'
import { Duration, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { command, commandOutput } from '../../src/process/command-output.ts'
import { countsFromOxlintJson, StringWidthLint, StringWidthLintError } from './command.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/u, '')

// `bun run lint`'s runner: effect-tsgo runs Oxlint (`eslint-local-rules/rules.test.js` does too).
const effectTsgo = `${repositoryRoot}/node_modules/@effect/tsgo/dist/effect-tsgo.cjs`

const oxfmt = `${repositoryRoot}/node_modules/oxfmt/bin/oxfmt`

// Past five minutes a run is stuck.
const timeout = Duration.minutes(5)

const RootConfig = Schema.Struct({ ignorePatterns: Schema.Array(Schema.String) })

const failed = (message: string) => () => new StringWidthLintError({ message })

const countRules = { 'local/max-string-width': 'error' }

// A split statement spans lines: the spacing rule's whitespace fix sets it apart, as `bun run lint`
// asks.
const fixRules = {
  'local/max-string-width': ['error', { fix: true }],
  'anti-slop/require-readable-spacing': 'error'
}

/** The last line a failed tool printed, for its error. */
const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''

/**
 * A config with only `local/max-string-width` (with its splits attached when `fix`, and
 * `anti-slop/require-readable-spacing` to space them), in a temporary folder of its own that the
 * scope removes. The root config's ignore patterns go to Oxlint as `--ignore-pattern` flags, which
 * it reads from the repository root, its working folder.
 */
const writeConfig = (fix: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const text = yield* fs
      .readFileString(path.join(repositoryRoot, '.oxlintrc.json'))
      .pipe(Effect.mapError(failed('could not read .oxlintrc.json')))

    const { ignorePatterns } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RootConfig))(
      text
    ).pipe(Effect.mapError(failed('.oxlintrc.json has no ignorePatterns')))

    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: 'string-width-' })
      .pipe(Effect.mapError(failed('could not make a temporary folder')))

    const config = path.join(directory, 'oxlintrc.json')

    yield* fs
      .writeFileString(
        config,
        JSON.stringify({
          plugins: [],
          jsPlugins: [
            path.join(repositoryRoot, 'eslint-local-rules/index.js'),
            {
              name: 'anti-slop',
              specifier: path.join(repositoryRoot, 'tools/oxlint/anti-slop/index.ts')
            }
          ],
          categories: { correctness: 'off' },
          rules: fix ? fixRules : countRules
        })
      )
      .pipe(Effect.mapError(failed(`could not write ${config}`)))

    return { config, ignorePatterns }
  })

/** A tool run in the repository root to its end, or failed after `timeout`. */
const run = (args: ReadonlyArray<string>, name: string) =>
  commandOutput(command(repositoryRoot, process.execPath, args)).pipe(
    Effect.mapError(failed(`${name} could not run`)),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new StringWidthLintError({ message: `${name} ran past 5 minutes` }))
    })
  )

/**
 * Oxlint's JSON report on `paths`, fixing them first when `fix`; it exits 1 when it reports
 * anything, which is no failure here.
 */
const lint = (paths: ReadonlyArray<string>, fix: boolean) =>
  Effect.gen(function* () {
    const { config, ignorePatterns } = yield* writeConfig(fix)

    const output = yield* run(
      [
        effectTsgo,
        '--tsrs-lint',
        'oxlint',
        '-c',
        config,
        ...ignorePatterns.map(pattern => `--ignore-pattern=${pattern}`),
        ...(fix ? ['--fix'] : []),
        '--format',
        'json',
        ...paths
      ],
      'oxlint'
    )

    const reported =
      output.exitCode === 0 || (output.exitCode === 1 && output.stdout.trim().startsWith('{'))

    return reported
      ? output.stdout
      : yield* new StringWidthLintError({ message: `oxlint failed: ${lastLine(output.stderr)}` })
  }).pipe(Effect.scoped)

/** Oxfmt over `paths` with the repository's own config, wherever the files are. */
const format = (paths: ReadonlyArray<string>) =>
  run([oxfmt, '-c', `${repositoryRoot}/.oxfmtrc.json`, ...paths], 'oxfmt').pipe(
    Effect.flatMap(output =>
      output.exitCode === 0
        ? Effect.void
        : Effect.fail(
            new StringWidthLintError({ message: `oxfmt failed: ${lastLine(output.stderr)}` })
          )
    )
  )

/** The live lint, on the platform's processes and files. */
export const StringWidthLintLive = Layer.effect(StringWidthLint)(
  Effect.gen(function* () {
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >()

    return {
      counts: paths =>
        lint(paths, false).pipe(
          Effect.flatMap(countsFromOxlintJson),
          Effect.provideContext(services)
        ),
      fix: paths => lint(paths, true).pipe(Effect.asVoid, Effect.provideContext(services)),
      format: paths => format(paths).pipe(Effect.provideContext(services))
    }
  })
)
