import { Option, Predicate, Schema } from 'effect'
import type { Types } from 'effect'
import type { CiClass, CiEvent, CiJob, CiJobState } from '../api/box.ts'

// GitHub's Actions answers as the box status reads them (runs, jobs, runners, annotations), from
// the minter's kept answers or `merge-queue`'s own reads: each list item decoded on its own, so one
// GitHub changed leaves the rest. Moved from Panel (`src/lib/data/panel/ci-github.ts`).

const NullableString = Schema.NullOr(Schema.String)

/** A workflow run (`GET repos/<repo>/actions/runs…`, `…/runs/<id>`). */
export const BoxRun = Schema.Struct({
  id: Schema.Number,
  display_title: Schema.String,
  event: Schema.String,
  status: NullableString,
  conclusion: NullableString,
  head_branch: NullableString,
  run_attempt: Schema.Number,
  run_started_at: Schema.String,
  updated_at: Schema.String,
  html_url: Schema.String,
  /** Its workflow's name and file (`.github/workflows/verify.yml`), and its commit. */
  name: Schema.optionalKey(NullableString),
  path: Schema.optionalKey(Schema.String),
  head_sha: Schema.optionalKey(Schema.String),
  /** Absent from lists asked with `exclude_pull_requests=true` (the minter's). */
  pull_requests: Schema.optionalKey(Schema.Array(Schema.Struct({ number: Schema.Number })))
})

export type BoxRun = typeof BoxRun.Type

const BoxStep = Schema.Struct({ name: Schema.String, conclusion: NullableString })

/** A job of a run's attempt (`…/runs/<id>/attempts/<n>/jobs`). */
export const BoxJob = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  status: Schema.String,
  conclusion: NullableString,
  labels: Schema.Array(Schema.String),
  started_at: NullableString,
  completed_at: NullableString,
  steps: Schema.optionalKey(Schema.Array(BoxStep))
})

export type BoxJob = typeof BoxJob.Type

/** A self-hosted runner (`…/actions/runners`). */
export const BoxRunner = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  busy: Schema.Boolean
})

export type BoxRunner = typeof BoxRunner.Type

/** A check run's annotation (`…/check-runs/<job id>/annotations`): a reporter's failure line. */
export const BoxAnnotation = Schema.Struct({
  path: NullableString,
  start_line: Schema.NullOr(Schema.Number),
  annotation_level: Schema.String,
  message: NullableString,
  title: Schema.optionalKey(NullableString)
})

export type BoxAnnotation = typeof BoxAnnotation.Type

/**
 * A list GitHub answers (`{ <field>: [...] }`, or a bare array): each item decoded on its own;
 * none when the answer is no such list.
 */
const items =
  <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    field: string | undefined
  ) =>
  (json: Schema.Json): Option.Option<ReadonlyArray<S['Type']>> => {
    const decodeItem = Schema.decodeUnknownOption(schema)

    const list =
      field === undefined ? json : Predicate.hasProperty(json, field) ? json[field] : undefined

    return Array.isArray(list)
      ? Option.some(list.flatMap(item => Option.toArray(decodeItem(item))))
      : Option.none()
  }

export const parseRunList = items(BoxRun, 'workflow_runs')

export const parseRun = Schema.decodeUnknownOption(BoxRun)

export const parseJobList = items(BoxJob, 'jobs')

export const parseRunnerList = items(BoxRunner, 'runners')

export const parseAnnotations = items(BoxAnnotation, undefined)

/** The run's page on GitHub, only ever a `https://github.com/` address. */
export const runUrl = (repo: string, run: Pick<BoxRun, 'id' | 'html_url'>) =>
  run.html_url.startsWith('https://github.com/')
    ? run.html_url
    : `https://github.com/${repo}/actions/runs/${run.id}`

// The API paths, exactly as the minter asks them (box `ci-runner/bin/ci-runner-mint`): its kept
// answers are found by the path.

/** A repository's runs in one status, as the minter lists them. */
export const runListPath = (repo: string, status: 'queued' | 'pending' | 'in_progress') =>
  `repos/${repo}/actions/runs?status=${status}&per_page=100&exclude_pull_requests=true`

/** The jobs of a run's attempt, as the minter reads them. */
export const jobListPath = (repo: string, id: number, attempt: number) =>
  `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`

/** One run (the minter reads it for an admitted run its lists missed; `merge-queue` for its PR). */
export const runPath = (repo: string, id: number) => `repos/${repo}/actions/runs/${id}`

/** A repository's self-hosted runners, as the minter lists them. */
export const runnerListPath = (repo: string) => `repos/${repo}/actions/runners?per_page=100`

/** A repository's latest finished runs (`merge-queue`'s own read: the minter never lists them). */
export const finishedListPath = (repo: string) =>
  `repos/${repo}/actions/runs?status=completed&per_page=20&exclude_pull_requests=true`

/** A job's annotations (a job is a check run of the same id). */
export const annotationsPath = (repo: string, job: number) =>
  `repos/${repo}/check-runs/${job}/annotations`

/**
 * The box's labels (`config.env`): what a full and a light run's jobs ask for from the minter, and
 * the listener's scale sets (`CI_LISTENER_REPOS`: `<repo>-gate`, `-normal`, `-tail` full,
 * `-light` light), which a job names alone.
 */
export type BoxLabels = {
  readonly full: string
  readonly light: string
  readonly sets?: { readonly full: ReadonlyArray<string>; readonly light: ReadonlyArray<string> }
}

/** Which of the box's queues a job is for, if any: the minter's labels, or a listener set's. */
export const jobClass = (job: BoxJob, labels: BoxLabels): CiClass | undefined => {
  const sets = labels.sets ?? { full: [], light: [] }

  if (job.labels.includes(labels.light) || sets.light.some(set => job.labels.includes(set))) {
    return 'light'
  }

  if (job.labels.includes(labels.full) || sets.full.some(set => job.labels.includes(set))) {
    return 'full'
  }

  return undefined
}

/**
 * The listener's scale sets for its repositories (box `ci-runner.md`, § The listener):
 * `<name>[-<tag>]-<class>`, the gate, normal and tail sets full, the light set light.
 */
export const listenerSets = (repos: ReadonlyArray<string>, tag = '') => {
  const name = (repo: string, set: string) =>
    [repo.slice(repo.indexOf('/') + 1), ...(tag === '' ? [] : [tag]), set].join('-')

  return {
    full: repos.flatMap(repo => ['gate', 'normal', 'tail'].map(set => name(repo, set))),
    light: repos.map(repo => name(repo, 'light'))
  }
}

/** A run's queue: full when any job asks for the full label, light when only the light one. */
export const runClass = (jobs: ReadonlyArray<BoxJob>, labels: BoxLabels): CiClass | undefined => {
  const classes = jobs.map(job => jobClass(job, labels))

  if (classes.includes('full')) return 'full'

  return classes.includes('light') ? 'light' : undefined
}

const failedConclusions: ReadonlySet<string> = new Set(['failure', 'timed_out', 'startup_failure'])

/** A job's chip: waiting to start, running, or how it ended. */
export const jobState = (job: BoxJob): CiJobState => {
  if (job.status === 'in_progress') return 'running'

  if (job.status !== 'completed') return 'queued'

  if (job.conclusion === 'success') return 'success'

  if (job.conclusion !== null && failedConclusions.has(job.conclusion)) return 'failure'

  return job.conclusion === 'cancelled' ? 'cancelled' : 'skipped'
}

/** A finished run's conclusion that says it failed (a cancelled run did not). */
export const isFailure = (conclusion: string | null) =>
  conclusion !== null && failedConclusions.has(conclusion)

/** Still to run or running: a job that holds its run's place in the admission. */
export const isLive = (job: BoxJob) => job.status !== 'completed'

/** The jobs on the box as chips, in GitHub's order. */
export const boxJobs = (jobs: ReadonlyArray<BoxJob>, labels: BoxLabels): ReadonlyArray<CiJob> =>
  jobs.flatMap(job =>
    jobClass(job, labels) === undefined ? [] : [{ name: job.name, state: jobState(job) }]
  )

const gateBranchPattern = /^gate\/pr-(\d+)$/u

/** What started a run, from GitHub's event and branch; the gate's dispatch is its own. */
export const eventFrom = (event: string | null, branch: string | null): CiEvent => {
  if (event === 'pull_request' || event === 'push') return event

  if (event === 'workflow_dispatch') {
    return gateBranchPattern.test(branch ?? '') ? 'gate' : 'dispatch'
  }

  return 'other'
}

/** What started the run; the merge gate's dispatch on `gate/pr-<N>` is its own. */
export const eventOf = (run: BoxRun): CiEvent => eventFrom(run.event, run.head_branch)

/** The pull request a gate branch (`gate/pr-<N>`) is for; none for any other branch. */
export const gatePr = (branch: string | null) => {
  const gate = gateBranchPattern.exec(branch ?? '')?.[1]

  return gate === undefined ? undefined : Number(gate)
}

/** The run's pull request: the gate branch's number, else the one GitHub names. */
export const prOf = (run: BoxRun): number | undefined =>
  gatePr(run.head_branch) ?? run.pull_requests?.[0]?.number

/** An ISO time as epoch ms; none for GitHub's year-1 "not yet" and anything unreadable. */
export const timeOf = (value: string | null | undefined) => {
  const time = value === null || value === undefined ? Number.NaN : Date.parse(value)

  return Number.isFinite(time) && time > 0 ? time : undefined
}

/** When the run's first job on the box started; none while every one waits. */
export const runningSince = (jobs: ReadonlyArray<BoxJob>, labels: BoxLabels) => {
  const starts = jobs.flatMap(job => {
    const started = timeOf(job.started_at)

    return jobClass(job, labels) !== undefined && job.status !== 'queued' && started !== undefined
      ? [started]
      : []
  })

  return starts.length === 0 ? undefined : Math.min(...starts)
}

/** An exit code says nothing a reporter's line would: those are skipped. */
const isExitLine = (annotation: BoxAnnotation) =>
  /^Process completed with exit code \d+/u.test(annotation.message ?? '')

/** The first line of a message, trimmed, at most `max` characters. */
const firstLine = (text: string, max = 240) => {
  const line = text.trim().split('\n')[0]?.trim() ?? ''

  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * A reporter's title without what the place already says: Vitest's `[unit] src/a.test.ts > suite >
 * test` becomes `suite > test`.
 */
const testTitle = (title: string | undefined, place: string | undefined) => {
  const bare = title?.replace(/^\[[^\]]*\]\s*/u, '')

  return place !== undefined && bare?.startsWith(place) === true
    ? bare.slice(place.length).replace(/^\s*>\s*/u, '')
    : bare
}

/** What a failed job's annotations say: a test and a message, each when there is one. */
export type FailureCause = { readonly test?: string; readonly message?: string }

/**
 * What a failed job's annotations say: the first failure a reporter left (a test's file and line,
 * its title), not the runner's own "exit code" line; none without one.
 */
export const failureCause = (
  annotations: ReadonlyArray<BoxAnnotation>
): FailureCause | undefined => {
  const annotation = annotations.find(
    candidate => candidate.annotation_level === 'failure' && !isExitLine(candidate)
  )

  if (annotation === undefined) return undefined

  const path = annotation.path ?? ''
  const place = path === '' || path.startsWith('.github') ? undefined : path
  const title = testTitle(annotation.title ?? undefined, place)
  const line = annotation.start_line === null ? '' : `:${annotation.start_line}`

  const test = [place === undefined ? undefined : `${place}${line}`, title]
    .filter(part => part !== undefined && part !== '')
    .join(' › ')

  const message = firstLine(annotation.message ?? '')
  const cause: Types.Mutable<FailureCause> = {}

  if (test !== '') cause.test = test

  if (message !== '') cause.message = message

  // An annotation that names nothing says nothing.
  return test === '' && message === '' ? undefined : cause
}

/** A failed job's first failed step. */
export const failedStep = (job: BoxJob) =>
  job.steps?.find(step => step.conclusion !== null && failedConclusions.has(step.conclusion))?.name
