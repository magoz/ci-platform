import { Option, Schema } from 'effect'
import type { Types } from 'effect'
import type { TmEntry } from '../api/status.ts'
import { ViewStage } from '../api/status.ts'

// tm.sh's status files: the web merge script writes one per pull request, `<dir>/pr-<N>.json`,
// replaced atomically at each stage (schema `version` 1):
//
//   { "version": 1, "repo": "acme/web", "pr": 820, "head": "<40-hex sha>", "title": "…",
//     "stage": "waiting" | "gate" | "merged" | "deploy" | "smoke",
//     "outcome": "running" | "passed" | "failed" | "stopped", "detail": "…",
//     "startedAt": <unix s>, "stageAt": <unix s>, "updatedAt": <unix s>, "pid": <tm.sh's pid>,
//     "dry": false, "gateRun": <run id>, "prRun": <run id>, "deployRun": <run id> }
//
// `title`, `detail` and the run ids only once known. `merge-queue` reads them, never writes them,
// and shows them beside its own entries (`source: "tm.sh"`) until tm.sh is retired. Moved from
// Panel (`src/lib/data/panel/ci-gate.ts`).

/** One status file as tm.sh writes it. */
export const TmStatusFile = Schema.Struct({
  version: Schema.Literal(1),
  repo: Schema.String,
  pr: Schema.Int,
  head: Schema.String,
  title: Schema.optionalKey(Schema.String),
  stage: ViewStage,
  outcome: Schema.Literals(['running', 'passed', 'failed', 'stopped']),
  detail: Schema.optionalKey(Schema.String),
  startedAt: Schema.Number,
  stageAt: Schema.optionalKey(Schema.Number),
  updatedAt: Schema.Number,
  pid: Schema.Number,
  dry: Schema.Boolean,
  gateRun: Schema.optionalKey(Schema.Int),
  prRun: Schema.optionalKey(Schema.Int),
  deployRun: Schema.optionalKey(Schema.Int)
})

export type TmStatusFile = typeof TmStatusFile.Type

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(TmStatusFile))

/** A status file's text; none when it is not one (half a file cannot be: they are renamed in). */
export const parseTmStatus = (text: string) => decodeStatus(text)

/** The status files that parse, the rest skipped. */
export const tmStatuses = (texts: ReadonlyArray<string>) =>
  texts.flatMap(text => Option.toArray(parseTmStatus(text)))

/** How long an ended pull request stays in the view. */
export const tmKeepAfter = 60 * 60_000

/** The gate's place first, those waiting for it, then the merged ones still watched. */
const stageRank: Readonly<Record<TmEntry['stage'], number>> = {
  gate: 0,
  waiting: 1,
  merged: 2,
  deploy: 3,
  smoke: 4
}

const toEntry = (file: TmStatusFile, outcome: TmEntry['outcome']): TmEntry => {
  const entry: Types.Mutable<TmEntry> = {
    pr: file.pr,
    stage: file.stage,
    outcome,
    startedAt: file.startedAt * 1000,
    stageAt: (file.stageAt ?? file.updatedAt) * 1000,
    updatedAt: file.updatedAt * 1000,
    dry: file.dry,
    source: 'tm.sh',
    repo: file.repo,
    head: file.head
  }

  if (file.title !== undefined) entry.title = file.title

  if (file.detail !== undefined) entry.detail = file.detail

  if (file.gateRun !== undefined) entry.gateRun = file.gateRun

  if (file.deployRun !== undefined) entry.deployRun = file.deployRun

  return entry
}

/**
 * tm.sh's entries from its status files: each pull request's latest (the newest file wins), still
 * going while its tm.sh runs (`alive`, by pid; a running one whose process is gone is `stopped`),
 * ended ones for an hour. Going first, in the gate's order: the one gating, those waiting by when
 * they came, then merged ones still watched; then ended ones, newest first.
 */
export const tmEntries = (
  files: ReadonlyArray<TmStatusFile>,
  alive: (pid: number) => boolean,
  now: number
): ReadonlyArray<TmEntry> => {
  const latest = new Map<number, TmStatusFile>()

  for (const file of files) {
    const known = latest.get(file.pr)

    if (known === undefined || file.updatedAt >= known.updatedAt) latest.set(file.pr, file)
  }

  const entries = Array.from(latest.values()).flatMap(file => {
    const outcome =
      file.outcome === 'running' ? (alive(file.pid) ? 'active' : 'stopped') : file.outcome

    if (outcome !== 'active' && now - file.updatedAt * 1000 > tmKeepAfter) return []

    return [toEntry(file, outcome)]
  })

  const going = entries
    .filter(entry => entry.outcome === 'active')
    .toSorted(
      (left, right) =>
        stageRank[left.stage] - stageRank[right.stage] || left.startedAt - right.startedAt
    )

  const ended = entries
    .filter(entry => entry.outcome !== 'active')
    .toSorted((left, right) => right.updatedAt - left.updatedAt)

  return [...going, ...ended]
}
