import { Effect, FileSystem, Schema } from 'effect'
import { command, commandOutput } from '../../src/process/command-output.ts'
import { docsProblems } from './check.ts'

export class DocsCheckError extends Schema.TaggedError<DocsCheckError>()('DocsCheckError', {
  message: Schema.String
}) {}

// Vendored or test-only Markdown: not this repository's prose.
const skipped = ['tools/oxlint/anti-slop/', 'eslint-local-rules/fixtures/']

/** Every folder above `file` (`a/b/c.md` → `a/`, `a/b/`). */
const foldersOf = (file: string) =>
  file
    .split('/')
    .slice(0, -1)
    .map((_, index, parts) => `${parts.slice(0, index + 1).join('/')}/`)

/**
 * The repository's files as git lists them (tracked, and untracked ones `.gitignore` keeps), each
 * Markdown file checked against them.
 */
export const checkDocs = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const listed = yield* commandOutput(
      command(root, 'git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    ).pipe(Effect.mapError(() => new DocsCheckError({ message: 'git ls-files could not run' })))

    if (listed.exitCode !== 0) {
      return yield* new DocsCheckError({ message: `git ls-files failed: ${listed.stderr.trim()}` })
    }

    const files = listed.stdout.split('\0').filter(file => file !== '')
    const present = new Set([...files, ...files.flatMap(foldersOf)])
    const names = new Set(files.map(file => file.slice(file.lastIndexOf('/') + 1)))

    // A path, or a bare file name some file of the repository has (`main.ts`).
    const exists = (path: string) =>
      present.has(path) || present.has(`${path}/`) || (!path.includes('/') && names.has(path))

    const markdown = files.filter(
      file => file.endsWith('.md') && !skipped.some(prefix => file.startsWith(prefix))
    )

    const problems = yield* Effect.forEach(markdown, file =>
      fs.readFileString(`${root}/${file}`).pipe(
        Effect.mapBoth({
          onSuccess: text => docsProblems(file, text, exists),
          onFailure: () => new DocsCheckError({ message: `${file} could not be read` })
        })
      )
    )

    return { checked: markdown.length, problems: problems.flat() }
  })
