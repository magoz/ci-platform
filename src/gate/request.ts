import { Option, Schema } from 'effect'
import { RepoName, Sha, StatusDescription } from '../github/types.ts'

/** What a merge asks for: the pull request at this head, gated, then (unless dry) merged. */
export const GateRequest = Schema.Struct({
  repo: RepoName,
  pr: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The head the review covered: the gate refuses to merge any other (HEAD MOVED). */
  head: Sha,
  /** The `review` status's description: who reviewed, and the verdict. */
  review: Schema.String,
  /** Everything but marking ready, the `review` status and the merge. */
  dry: Schema.Boolean,
  /** The review covered a change to the CI's own definition (`.github/`, the test configs). */
  ciChangesReviewed: Schema.Boolean,
  /** After the merge, wait for main's push run and report its deploy and smoke step. */
  watchDeploy: Schema.Boolean
})

export type GateRequest = typeof GateRequest.Type

// GitHub's limit on a commit status's description, in characters.
const descriptionLimit = 140

/**
 * The review description as GitHub takes it: cut to 140 characters (code points, never a byte or
 * half a pair), refused when blank or holding a control character (a newline). `cut` says whether
 * it was cut, for the log.
 */
export const reviewDescription = (review: string) => {
  const characters = [...review]
  const text = characters.slice(0, descriptionLimit).join('')

  if (text.trim() === '' || /\p{Cc}/u.test(text)) return Option.none()

  return Option.map(decodeDescription(text), description => ({
    text: description,
    cut: characters.length > descriptionLimit
  }))
}

const decodeDescription = Schema.decodeUnknownOption(StatusDescription)

// The squash body's summary, in characters.
const summaryLimit = 1500

/**
 * The squash body's summary: the first paragraph of the pull request's body (headings and blank
 * lines before it skipped; it ends at a blank line or a heading), cut to 1500 characters.
 */
export const squashSummary = (body: string | null) => {
  const lines = (body ?? '').replaceAll('\r', '').split('\n')
  const start = lines.findIndex(line => line.trim() !== '' && !line.startsWith('#'))
  const rest = start === -1 ? [] : lines.slice(start)
  const end = rest.findIndex(line => line.trim() === '' || line.startsWith('#'))
  const paragraph = (end === -1 ? rest : rest.slice(0, end)).join('\n')

  return [...paragraph].slice(0, summaryLimit).join('')
}

/**
 * The squash commit's body: its summary (`squashSummary`), then the trailer naming the gate run,
 * which main's push run reads (`gate-verified`).
 */
export const mergeMessage = (body: string | null, trailer: string, gateRun: number) => {
  const summary = squashSummary(body)
  const line = `${trailer}: ${gateRun}`

  return summary === '' ? line : `${summary}\n\n${line}`
}

/** The squash commit's subject: the pull request's title and number, as GitHub writes it. */
export const mergeTitle = (title: string, pr: number) => `${title} (#${pr})`
