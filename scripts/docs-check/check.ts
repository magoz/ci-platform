// `bun run docs:check`, kept minimal (owner, 2026-12-08): Markdown prose fits 100 columns, and
// each repository path a doc names in a backtick span exists. Known limits, which reviewers read
// for: no ragged-line check and no split code span check (web's has both), Markdown links are not
// followed, a path outside backticks is not read, a bare file name passes when any file has that
// name, another repository's path (`owner/repo:path`) and anything with a pattern or placeholder
// mark are not read, and a plan's paths are not checked (they name files still to come).

/** One finding: where, and what is wrong. */
export type DocsProblem = {
  readonly file: string
  readonly line: number
  readonly message: string
}

const maxWidth = 100

// A backtick span that names a repository path: no spaces, a slash or a file extension, and none
// of the marks a pattern, placeholder, URL or command carries. Another repository's path is
// written `<owner>/<repository>:<path>` (`acme/web:cli/string-width/`): its colon leaves it out.
const pathLike = /^(?:[\w.@-]+\/)*[\w.@-]+(?:\/|\.(?:md|ts|js|json|yml|yaml|sh|service|toml))$/u

const notAPath = /[<>*~{}$:=]|^\.{0,2}\/|^-/u

const isFence = (line: string) => /^\s*(?:```|~~~)/u.test(line)

/** The Markdown lines outside fenced code, with their 1-based numbers. */
const proseLines = (text: string) => {
  const lines: Array<{ readonly line: number; readonly text: string }> = []
  let fenced = false

  for (const [index, line] of text.split('\n').entries()) {
    if (isFence(line)) {
      fenced = !fenced
    } else if (!fenced) {
      lines.push({ line: index + 1, text: line })
    }
  }

  return lines
}

/**
 * A Markdown file's prose lines past 100 characters (a table row, a heading and a line that is one
 * link or code span alone are exempt: none can wrap).
 */
export const widthProblems = (file: string, text: string): ReadonlyArray<DocsProblem> =>
  proseLines(text)
    .filter(
      ({ text: line }) =>
        [...line].length > maxWidth &&
        !line.trimStart().startsWith('|') &&
        !line.trimStart().startsWith('#') &&
        line.trim().includes(' ')
    )
    .map(({ line, text: content }) => ({
      file,
      line,
      message: `${[...content].length} characters, past ${maxWidth}: wrap the paragraph`
    }))

/** Each repository path a file names in a backtick span, with the line it is on. */
export const namedPaths = (text: string) =>
  proseLines(text).flatMap(({ line, text: content }) =>
    [...content.matchAll(/`([^`]+)`/gu)].flatMap(match => {
      const span = match[1] ?? ''

      return pathLike.test(span) && !notAPath.test(span) ? [{ line, path: span }] : []
    })
  )

/**
 * The paths a Markdown file names that do not exist, by `exists` (a path relative to the
 * repository root, or to the file's own folder).
 */
export const referenceProblems = (
  file: string,
  text: string,
  exists: (path: string) => boolean
): ReadonlyArray<DocsProblem> => {
  const folder = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : ''

  return namedPaths(text)
    .filter(({ path }) => !exists(path) && !exists(`${folder}${path}`))
    .map(({ line, path }) => ({ file, line, message: `\`${path}\` names no file or folder` }))
}

/** Plans name files that do not exist yet: only their width is checked. */
export const checksReferences = (file: string) => !file.startsWith('plans/')

/** Every problem of one Markdown file. */
export const docsProblems = (
  file: string,
  text: string,
  exists: (path: string) => boolean
): ReadonlyArray<DocsProblem> => [
  ...widthProblems(file, text),
  ...(checksReferences(file) ? referenceProblems(file, text, exists) : [])
]

/** The report `bun run docs:check` prints. */
export const renderDocsProblems = (checked: number, problems: ReadonlyArray<DocsProblem>) =>
  problems.length === 0
    ? `docs:check: ${checked} Markdown files: prose fits the width and every named path exists.`
    : [
        `docs:check: ${problems.length} problems in ${checked} Markdown files:`,
        ...problems.map(problem => `  ${problem.file}:${problem.line}  ${problem.message}`)
      ].join('\n')
