import { Clock, Context, Effect, Layer, Option, Ref, Semaphore } from 'effect'
import type { Schema, Types } from 'effect'
import type {
  BoxSummary,
  CiBox,
  CiFailure,
  CiListenerBudgets,
  CiRun,
  WorkflowStage
} from '../api/box.ts'
import type { TmEntry } from '../api/status.ts'
import { GitHubRequestFailed, GitHubUnexpected } from '../github/errors.ts'
import type { GitHubError } from '../github/errors.ts'
import { GitHubTransport } from '../github/transport.ts'
import type { GitHubUsage } from '../github/transport.ts'
import { BoxFiles } from './files.ts'
import type { HostReading } from './files.ts'
import {
  annotationsPath,
  boxJobs,
  eventOf,
  failedStep,
  failureCause,
  finishedListPath,
  isFailure,
  jobClass,
  jobListPath,
  parseAnnotations,
  parseJobList,
  parseRun,
  parseRunList,
  prOf,
  runClass,
  runningSince,
  runPath,
  runUrl,
  timeOf
} from './github.ts'
import type { BoxJob, BoxLabels, BoxRun } from './github.ts'
import { tmEntries, tmStatuses } from './tm.ts'
import { contentsPath, parseContents, workflowStages } from './workflow.ts'
import { runnerConfig } from './env.ts'
import type { RunnerConfig } from './env.ts'
import { listenerDenial, listenerFresh, listenerRuns, parseListenerQueue } from './listener.ts'
import type { ListenerQueueFile, ListenerRun } from './listener.ts'

// The box's CI for `GET /api/status` (moved from Panel's `src/lib/data/panel/ci.ts`): the runs the
// listener holds (its `queue.json`, admitted and waiting, in its order), the runner's `config.env`,
// `/proc/pressure` and tm.sh's status files on this machine; from GitHub, each a conditional
// request through `merge-queue`'s transport (a 304 costs nothing; the owner's quota is shared, the
// dashboard asks within a third of `merge-queue`'s budget): each held run and its jobs (again at
// most every 10 s, while someone looks), finished runs (once a minute), a failed run's jobs and
// annotations (once per run), a shown run's workflow file at its commit (its stages: once per file
// and commit).

/** A run the listener holds, as GitHub last answered for it (its jobs: none until read). */
export type HeldRun = {
  readonly held: ListenerRun
  readonly run: BoxRun
  readonly jobs: ReadonlyArray<BoxJob> | undefined
}

/** What a run's row needs beyond GitHub's run: its pull request and a better title. */
export type RunFacts = {
  /** A pull request run's number (the gate's comes from its branch). */
  readonly pr: (repo: string, id: number) => number | undefined
  /** The merge gate's title for a pull request of its repository (the gate run's is `verify`). */
  readonly gateTitle: (repo: string, pr: number) => string | undefined
  /** Its workflow's jobs, once read at its commit (`src/box/workflow.ts`). */
  readonly stages: (repo: string, run: BoxRun) => ReadonlyArray<WorkflowStage> | undefined
}

const keyOf = (repo: string, id: number) => `${repo}#${id}`

const runPr = (repo: string, run: BoxRun, facts: RunFacts) =>
  prOf(run) ?? (eventOf(run) === 'pull_request' ? facts.pr(repo, run.id) : undefined)

const runTitle = (repo: string, run: BoxRun, pr: number | undefined, facts: RunFacts) =>
  (eventOf(run) === 'gate' && pr !== undefined ? facts.gateTitle(repo, pr) : undefined) ??
  run.display_title

/**
 * A held run's row: GitHub's run, its jobs on the box once read (else the listener's), its lane
 * from its jobs' sets (else the listener's).
 */
export const toCiRun = (entry: HeldRun, labels: BoxLabels, facts: RunFacts): CiRun => {
  const { held, run, jobs } = entry
  const repo = held.repo
  const pr = runPr(repo, run, facts)
  const since = jobs === undefined ? undefined : runningSince(jobs, labels)

  const row: Types.Mutable<CiRun> = {
    repo,
    id: run.id,
    url: runUrl(repo, run),
    event: eventOf(run),
    branch: run.head_branch ?? '',
    title: runTitle(repo, run, pr, facts),
    class: (jobs === undefined ? undefined : runClass(jobs, labels)) ?? held.lane,
    startedAt: timeOf(run.run_started_at) ?? held.firstSeen,
    jobs: jobs === undefined ? held.jobs : boxJobs(jobs, labels)
  }

  if (pr !== undefined) row.pr = pr

  if (since !== undefined) row.runningSince = since

  if (run.status !== null) row.status = run.status

  if (run.conclusion !== null) row.conclusion = run.conclusion

  if (run.name !== undefined && run.name !== null) row.workflow = run.name

  const stages = facts.stages(repo, run)

  if (stages !== undefined) row.stages = stages

  return row
}

/** The slots holding one of the listener's runners: its starting and running jobs. */
export const heldSlots = (file: ListenerQueueFile) =>
  Object.values(file.classes).reduce(
    (total, each) => total + each.starting.length + each.running.length,
    0
  )

/**
 * The machine's strip: the slots holding one of the listener's runners out of `CI_SLOTS`, the
 * listener's classes against their budgets and its history (a fresh queue only: none while it
 * does not run), the host's CPU and memory pressure (`some`) and swap in use.
 */
export const ciBox = (
  config: RunnerConfig,
  reading: HostReading,
  listener: Option.Option<ListenerQueueFile> = Option.none()
): CiBox => {
  const box: Types.Mutable<CiBox> = {
    slots: {
      used: Option.match(listener, { onNone: () => 0, onSome: heldSlots }),
      cap: config.slots
    }
  }

  const budgets = listenerBudgets(listener)

  if (Option.isSome(budgets)) box.listener = budgets.value

  if (Option.isSome(listener)) {
    const { history, apiCacheHits, apiCacheReads } = listener.value

    if (history && history.length > 0) {
      const sample = {
        jobs: history.length,
        meanWaitSeconds: Math.round(
          history.reduce((total, job) => total + job.waitSeconds, 0) / history.length
        ),
        hostedMinutes: history.reduce((total, job) => total + Math.ceil(job.wallSeconds / 60), 0)
      }

      box.history =
        apiCacheReads && apiCacheHits !== undefined
          ? { ...sample, apiCachePercent: Math.round((100 * apiCacheHits) / apiCacheReads) }
          : sample
    }
  }

  if (reading.cpu !== undefined) box.cpu = reading.cpu

  if (reading.memory !== undefined) box.memory = reading.memory

  if (reading.swap !== undefined) box.swap = reading.swap

  return box
}

/**
 * The listener's classes against their budgets, from its queue.json (`slots.budgets`, `slots.used`:
 * gate and normal together as heavy); none without them (no listener, or one that stopped: pass a
 * fresh queue only).
 */
export const listenerBudgets = (
  file: Option.Option<ListenerQueueFile>
): Option.Option<CiListenerBudgets> =>
  Option.flatMap(file, found => {
    const budgets = found.slots?.budgets
    const used = found.slots?.used

    if (budgets === undefined || used === undefined) return Option.none()

    const of = (key: string) => ({ used: used[key] ?? 0, cap: budgets[key] ?? 0 })

    return Option.some({
      heavy: of('heavy'),
      reserve: budgets['gateReserve'] ?? 0,
      light: of('light'),
      tail: of('tail')
    })
  })

/** A finished run of one of the listener's repositories. */
export type FinishedRun = { readonly repo: string; readonly run: BoxRun }

const finishedAt = ({ run }: FinishedRun) => timeOf(run.updated_at) ?? 0

/**
 * The latest finished box run that passed or failed (a cancelled one, superseded by a newer push,
 * says neither), and the latest that failed.
 */
export const latestFinished = (
  finished: ReadonlyArray<FinishedRun>,
  isBox: (entry: FinishedRun) => boolean
) => {
  const decided = finished
    .filter(
      entry =>
        (entry.run.conclusion === 'success' || isFailure(entry.run.conclusion)) && isBox(entry)
    )
    .toSorted((left, right) => finishedAt(right) - finishedAt(left))

  return {
    failed: decided[0] !== undefined && isFailure(decided[0].run.conclusion),
    failure: decided.find(entry => isFailure(entry.run.conclusion))
  }
}

/** What a failed run's jobs and annotations say (read once per run). */
export type FailureDetail = Pick<CiFailure, 'job' | 'step' | 'test' | 'message'>

/** The failure's row: the run, then its failing job and why, once read. */
export const ciFailure = (
  entry: FinishedRun,
  detail: FailureDetail | undefined,
  facts: RunFacts
): CiFailure => {
  const { repo, run } = entry
  const pr = runPr(repo, run, facts)

  const row: Types.Mutable<CiFailure> = {
    repo,
    id: run.id,
    url: runUrl(repo, run),
    event: eventOf(run),
    branch: run.head_branch ?? '',
    title: runTitle(repo, run, pr, facts),
    at: finishedAt(entry),
    ...detail
  }

  if (pr !== undefined) row.pr = pr

  return row
}

/**
 * A repository's gate workflow file at a branch's tip (`.github/workflows/verify.yml` at `main`):
 * the stages a merge with no run yet will run.
 */
export type GateFile = { readonly repo: string; readonly path: string; readonly ref: string }

export type BoxStatusOperations = {
  /**
   * The box's CI now; none where no runner is installed (no `config.env`). Shared for 10 s by
   * everyone asking. `gateTitle` names a gated pull request's title (the gate run's own title is
   * `verify`); `gateFiles` the gate workflows whose stages to learn (`gateStages`).
   */
  readonly summary: (
    gateTitle: (repo: string, pr: number) => string | undefined,
    gateFiles?: ReadonlyArray<GateFile>
  ) => Effect.Effect<Option.Option<BoxSummary>>
  /**
   * The last summary at once (what `GET /api/status` serves), a fresh one computed in the
   * background when it is past 10 s: the status never waits for the box's reads (but the first
   * time, when there is none yet).
   */
  readonly latest: (
    gateTitle: (repo: string, pr: number) => string | undefined,
    gateFiles?: ReadonlyArray<GateFile>
  ) => Effect.Effect<Option.Option<BoxSummary>>
  /**
   * A gate workflow's stages at its branch's tip, as last read (a summary given the file learns
   * them, again each minute: a 304 when unchanged); none until read, or when there is no such file.
   */
  readonly gateStages: (file: GateFile) => Effect.Effect<ReadonlyArray<WorkflowStage> | undefined>
  /** tm.sh's entries, from its status files; none without its folder. */
  readonly tmEntries: Effect.Effect<ReadonlyArray<TmEntry>>
  /** The listener's queue.json, read now, parsed; none where it never wrote one. */
  readonly listenerQueue: Effect.Effect<Option.Option<ListenerQueueFile>>
}

/** The box's CI, read from the listener's queue, the box's files and GitHub (moved from Panel). */
export class BoxStatus extends Context.Service<BoxStatus, BoxStatusOperations>()(
  '@merge-queue/BoxStatus'
) {}

/**
 * The share of `merge-queue`'s hourly GitHub budget the dashboard may use: a third. Gates have the
 * rest, so someone watching the status never starves a merge.
 */
export const boxShare = 1 / 3

/** Whether the dashboard may ask GitHub: its share of the budget left, and no hold set. */
export const boxMayAsk = (usage: GitHubUsage, now: number) =>
  usage.used < usage.budget * boxShare && !Option.exists(usage.blockedUntil, until => until > now)

/** Finished runs are read at most this often (only while someone looks). */
export const finishedEvery = 60_000

/** A gate workflow GitHub said is not at its branch's tip is asked for again after this long. */
export const tipGoneEvery = 10 * 60_000

/** One summary serves every asker for this long. */
export const summaryEvery = 10_000

/** The answers kept per run, at most this many (the oldest go first). */
const cacheSize = 512

/** `remember` puts one last (dropping the first past `cacheSize`): a Map keeps insertion order. */
const remember = <A>(cache: Map<string, A>, key: string, value: A) => {
  cache.delete(key)
  cache.set(key, value)

  for (const oldest of cache.keys()) {
    if (cache.size <= cacheSize) break

    cache.delete(oldest)
  }
}

/** A read of a file: its body, GitHub's final word that there is none, or one to try later. */
type FileRead =
  | { readonly kind: 'body'; readonly body: Schema.Json }
  | { readonly kind: 'gone' }
  | { readonly kind: 'later' }

const gone: FileRead = { kind: 'gone' }

const later: FileRead = { kind: 'later' }

/** GitHub's final word: a 4xx but a rate limit's (429), or a body that is not the resource. */
const isFinal = (error: GitHubError) =>
  (error instanceof GitHubRequestFailed &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429) ||
  error instanceof GitHubUnexpected

/** A lookup kept per run: its answer, or when to try again after a failed read. */
type Lookup<A> = { readonly value: A } | { readonly retryAt: number }

/**
 * A failure's detail, or when to read it again; a failed annotations read keeps the job it found
 * (`partial`), so the retry asks for the annotations only.
 */
type FailureLookup =
  | { readonly value: FailureDetail }
  | {
      readonly retryAt: number
      readonly partial?: { readonly detail: FailureDetail; readonly job: number | undefined }
    }

const answered = <A>(lookup: Lookup<A> | undefined, now: number) =>
  lookup !== undefined && ('value' in lookup || lookup.retryAt > now)

export const makeBoxStatus = Effect.gen(function* () {
  const files = yield* BoxFiles
  const transport = yield* GitHubTransport
  const permit = yield* Semaphore.make(1)
  const scope = yield* Effect.scope
  // One background refresh at a time.
  const refreshing = yield* Ref.make(false)

  const last = yield* Ref.make<{
    readonly at: number
    readonly value: Option.Option<BoxSummary>
  }>({ at: Number.NEGATIVE_INFINITY, value: Option.none() })

  const finished = yield* Ref.make<{
    readonly at: number
    readonly runs: ReadonlyMap<string, ReadonlyArray<FinishedRun>>
  }>({ at: Number.NEGATIVE_INFINITY, runs: new Map() })

  // Kept per run (the latest `cacheSize`): its PR number, whether it ran on the box, why it failed,
  // and GitHub's last answer for a held run and its jobs (shown while a read fails). A failed read
  // is kept as such until `finishedEvery` later, never retried on every summary.
  const prs = new Map<string, number | undefined>()
  const boxRuns = new Map<string, Lookup<boolean>>()
  const failures = new Map<string, FailureLookup>()

  const heldReads = new Map<
    string,
    { readonly run: BoxRun; readonly jobs: ReadonlyArray<BoxJob> | undefined }
  >()

  // A workflow file's blob at a run's commit (`<repo>:<path>@<sha>`), and its jobs by blob
  // (`<repo>:<path>#<blob>`): a file read once per commit, parsed once per content.
  const workflowBlobs = new Map<string, Lookup<string | undefined>>()
  const workflowJobs = new Map<string, ReadonlyArray<WorkflowStage> | undefined>()
  // A gate workflow file at its branch's tip (`<repo>:<path>@<ref>`): its blob, when to read again.
  const tips = new Map<string, { readonly blob: string | undefined; readonly next: number }>()

  const tipKey = (file: GateFile) => `${file.repo}:${file.path}@${file.ref}`

  const workflowKey = (repo: string, run: BoxRun) =>
    run.path === undefined || run.head_sha === undefined
      ? undefined
      : `${repo}:${run.path}@${run.head_sha}`

  /** A run's stages as read (none until its workflow file is, or when it cannot be). */
  const stagesOf = (repo: string, run: BoxRun) => {
    const key = workflowKey(repo, run)
    const blob = key === undefined ? undefined : workflowBlobs.get(key)

    return blob === undefined || !('value' in blob) || blob.value === undefined
      ? undefined
      : workflowJobs.get(`${repo}:${run.path ?? ''}#${blob.value}`)
  }

  /** Whether the dashboard may ask GitHub now: its share of the budget left, nothing held. */
  const shareLeft = (now: number) => Effect.map(transport.usage, usage => boxMayAsk(usage, now))

  /**
   * One summary's way to GitHub: none once the dashboard's share of `merge-queue`'s budget is used
   * (each ask checks), else a conditional read (the transport keeps each path's ETag: an unchanged
   * answer is a free 304). A failed or skipped read is none.
   */
  const ask = (now: number) => (path: string) =>
    Effect.gen(function* () {
      if (!(yield* shareLeft(now))) return Option.none<Schema.Json>()

      return yield* transport.request({ method: 'GET', path }).pipe(
        Effect.map(response => response.body),
        Effect.orElseSucceed(() => Option.none<Schema.Json>())
      )
    })

  // A read whose failure says whether to try again: GitHub's final word on the path (a 4xx but a
  // rate limit's 429, a body that is not the resource) is `gone`; one not asked, or failed in a way
  // that passes (no answer, a 5xx, a rate limit, the budget), `later`.
  const read = (now: number) => (path: string) =>
    Effect.gen(function* () {
      if (!(yield* shareLeft(now))) return later

      return yield* transport.request({ method: 'GET', path }).pipe(
        Effect.map((response): FileRead =>
          Option.match(response.body, {
            onNone: () => gone,
            onSome: body => ({ kind: 'body', body })
          })
        ),
        Effect.catch(error => Effect.succeed(isFinal(error) ? gone : later))
      )
    })

  type Ask = ReturnType<typeof ask>

  type Read = ReturnType<typeof read>

  /**
   * Each run the listener holds, as GitHub answers it now (the run, then its attempt's jobs), else
   * as it last did; a run never read yet is left out until it is.
   */
  const heldRuns = (held: ReadonlyArray<ListenerRun>, asking: Ask) =>
    Effect.forEach(
      held,
      run =>
        Effect.gen(function* () {
          const key = keyOf(run.repo, run.id)
          const known = heldReads.get(key)
          const fresh = Option.flatMap(yield* asking(runPath(run.repo, run.id)), parseRun)
          const found = Option.getOrUndefined(fresh) ?? known?.run

          if (found === undefined) return []

          const jobs = Option.getOrUndefined(
            Option.flatMap(
              yield* asking(jobListPath(run.repo, run.id, found.run_attempt)),
              parseJobList
            )
          )

          const entry = { run: found, jobs: jobs ?? known?.jobs }

          remember(heldReads, key, entry)
          remember(prs, key, prOf(found))

          return [{ held: run, ...entry } satisfies HeldRun]
        }),
      { concurrency: 2 }
    ).pipe(Effect.map(lists => lists.flat()))

  /**
   * The workflow file of each run shown, at its commit: read once (in the dashboard's share of the
   * budget, through `read`). GitHub's final word (no such file, one too large to send, 1 MB and
   * up: `encoding` none) is kept as no stages; a read that may pass is tried again a minute later.
   */
  const learnStages = (held: ReadonlyArray<HeldRun>, read: Read, now: number) => {
    // One read per file and commit, however many runs share them.
    const asked = new Set<string>()

    return Effect.forEach(
      held.filter(entry => {
        const key = workflowKey(entry.held.repo, entry.run)

        if (key === undefined || asked.has(key) || answered(workflowBlobs.get(key), now)) {
          return false
        }

        asked.add(key)

        return true
      }),
      ({ held: { repo }, run }) =>
        Effect.gen(function* () {
          const key = workflowKey(repo, run)

          if (key === undefined || run.path === undefined || run.head_sha === undefined) return

          const answer = yield* read(contentsPath(repo, run.path, run.head_sha))

          if (answer.kind === 'later') {
            remember(workflowBlobs, key, { retryAt: now + finishedEvery })

            return
          }

          const file = answer.kind === 'body' ? parseContents(answer.body) : Option.none()

          if (Option.isNone(file)) {
            remember(workflowBlobs, key, { value: undefined })

            return
          }

          const parsed = `${repo}:${run.path}#${file.value.blob}`

          if (!workflowJobs.has(parsed)) {
            remember(workflowJobs, parsed, Option.getOrUndefined(workflowStages(file.value.text)))
          }

          remember(workflowBlobs, key, { value: file.value.blob })
        }),
      { concurrency: 2, discard: true }
    )
  }

  /**
   * Each gate workflow file at its branch's tip (`gateFiles`), read again a minute after the last
   * read (unchanged, GitHub's 304 costs nothing), ten minutes after GitHub said there is none
   * (a tip moves, so even that word is not final), a minute after a read that may pass.
   */
  const learnTips = (gateFiles: ReadonlyArray<GateFile>, read: Read, now: number) =>
    Effect.forEach(
      gateFiles.filter(file => (tips.get(tipKey(file))?.next ?? 0) <= now),
      file =>
        Effect.gen(function* () {
          const key = tipKey(file)
          const known = tips.get(key)
          const answer = yield* read(contentsPath(file.repo, file.path, file.ref))

          if (answer.kind === 'later') {
            remember(tips, key, { blob: known?.blob, next: now + finishedEvery })

            return
          }

          const found = answer.kind === 'body' ? parseContents(answer.body) : Option.none()

          if (Option.isNone(found)) {
            remember(tips, key, { blob: undefined, next: now + tipGoneEvery })

            return
          }

          const parsed = `${file.repo}:${file.path}#${found.value.blob}`

          if (!workflowJobs.has(parsed)) {
            remember(workflowJobs, parsed, Option.getOrUndefined(workflowStages(found.value.text)))
          }

          remember(tips, key, { blob: found.value.blob, next: now + finishedEvery })
        }),
      { concurrency: 2, discard: true }
    )

  /**
   * Whether a finished run ran on the box: seen held, else its jobs asked once (a failed read tried
   * again a minute later).
   */
  const isBoxRun = (config: RunnerConfig, asking: Ask, now: number) => (entry: FinishedRun) =>
    Effect.gen(function* () {
      const key = keyOf(entry.repo, entry.run.id)
      const known = boxRuns.get(key)

      if (known !== undefined && 'value' in known) return known.value

      if (known !== undefined && known.retryAt > now) return false

      const jobs = Option.flatMap(
        yield* asking(jobListPath(entry.repo, entry.run.id, entry.run.run_attempt)),
        parseJobList
      )

      const box = Option.exists(jobs, list => runClass(list, config.labels) !== undefined)

      remember(
        boxRuns,
        key,
        Option.isSome(jobs) ? { value: box } : { retryAt: now + finishedEvery }
      )

      return box
    })

  /**
   * Each repository's latest finished runs, at most once a minute (none asked while GitHub may
   * not be); a failed read keeps its last.
   */
  const finishedRuns = (config: RunnerConfig, now: number, ask: Ask, allowed: boolean) =>
    Effect.gen(function* () {
      const known = yield* Ref.get(finished)

      if (!allowed || now - known.at < finishedEvery) return Array.from(known.runs.values()).flat()

      const runs = new Map(known.runs)

      yield* Effect.forEach(
        config.repos,
        repo =>
          Effect.map(ask(finishedListPath(repo)), body =>
            Option.map(Option.flatMap(body, parseRunList), list =>
              runs.set(
                repo,
                list.map(run => ({ repo, run }))
              )
            )
          ),
        { concurrency: 2, discard: true }
      )

      yield* Ref.set(finished, { at: now, runs })

      return Array.from(runs.values()).flat()
    })

  /**
   * A failed run's failing job and why: read once; a failed read keeps what it has and is tried
   * again a minute later.
   */
  const failureDetail = (config: RunnerConfig, entry: FinishedRun, ask: Ask, now: number) =>
    Effect.gen(function* () {
      const key = `${keyOf(entry.repo, entry.run.id)}#${entry.run.run_attempt}`
      const known = failures.get(key)

      if (known !== undefined && 'value' in known) return known.value

      if (known !== undefined && known.retryAt > now) return known.partial?.detail

      // The failing job, once read, is kept: a retry reads only its annotations.
      const found =
        known?.partial ??
        (yield* Effect.map(
          ask(jobListPath(entry.repo, entry.run.id, entry.run.run_attempt)),
          body =>
            Option.map(Option.flatMap(body, parseJobList), list => {
              const job = list.find(
                candidate =>
                  jobClass(candidate, config.labels) !== undefined &&
                  isFailure(candidate.conclusion)
              )

              if (job === undefined) return { detail: {}, job: undefined }

              const step = failedStep(job)
              const detail: Types.Mutable<FailureDetail> = { job: job.name }

              if (step !== undefined) detail.step = step

              return { detail, job: job.id }
            })
        ).pipe(Effect.map(Option.getOrUndefined)))

      if (found === undefined) {
        remember(failures, key, { retryAt: now + finishedEvery })

        return undefined
      }

      if (found.job === undefined) {
        remember(failures, key, { value: found.detail })

        return found.detail
      }

      const annotations = Option.flatMap(
        yield* ask(annotationsPath(entry.repo, found.job)),
        parseAnnotations
      )

      if (Option.isNone(annotations)) {
        remember(failures, key, { retryAt: now + finishedEvery, partial: found })

        return found.detail
      }

      const detail: FailureDetail = { ...found.detail, ...failureCause(annotations.value) }

      remember(failures, key, { value: detail })

      return detail
    })

  const tm = Effect.gen(function* () {
    const texts = yield* files.gateStatuses

    if (Option.isNone(texts)) return []

    const statuses = tmStatuses(texts.value)
    const alive = new Set<number>()

    for (const status of statuses) {
      const command = yield* files.command(status.pid)

      if (Option.isSome(command) && command.value.includes('tm.sh')) alive.add(status.pid)
    }

    return tmEntries(statuses, pid => alive.has(pid), yield* Clock.currentTimeMillis)
  })

  const compute = (gateTitle: RunFacts['gateTitle'], gateFiles: ReadonlyArray<GateFile>) =>
    Effect.gen(function* () {
      const text = yield* files.config

      if (Option.isNone(text)) return Option.none<BoxSummary>()

      const now = yield* Clock.currentTimeMillis
      const config = runnerConfig(text.value)
      const asking = ask(now)
      const reading = read(now)
      const allowed = yield* shareLeft(now)
      const listenerQueue = parseListenerQueue(yield* files.listener)

      // A stopped listener's last queue (stale) is no evidence: none.
      const listener = listenerFresh(listenerQueue, now)
        ? listenerQueue
        : Option.none<ListenerQueueFile>()

      const held = yield* heldRuns(listenerRuns(listener), asking)
      const tmShown = yield* tm

      for (const entry of held) {
        remember(boxRuns, keyOf(entry.held.repo, entry.held.id), { value: true })
      }

      const facts: RunFacts = {
        pr: (repo, id) => prs.get(keyOf(repo, id)),
        stages: stagesOf,
        gateTitle: (repo, pr) =>
          gateTitle(repo, pr) ??
          tmShown.find(entry => entry.repo === repo && entry.pr === pr)?.title
      }

      yield* learnStages(held, reading, now)
      yield* learnTips(gateFiles, reading, now)

      const withDecision = (run: CiRun) => {
        const denial = listenerDenial(listenerQueue, now, run.repo, run.id)

        return denial === undefined ? run : { ...run, denial }
      }

      const rows = (state: ListenerRun['state']) =>
        held
          .filter(entry => entry.held.state === state)
          .map(entry => withDecision(toCiRun(entry, config.labels, facts)))

      const done = yield* finishedRuns(config, now, asking, allowed)
      const isBox = isBoxRun(config, asking, now)
      const box = new Set<FinishedRun>()

      // Newest first, up to the latest box run that failed: what decides the mark and the row.
      const decided = done
        .filter(entry => entry.run.conclusion === 'success' || isFailure(entry.run.conclusion))
        .toSorted((left, right) => finishedAt(right) - finishedAt(left))

      for (const entry of decided) {
        if (!(yield* isBox(entry))) continue

        box.add(entry)

        if (isFailure(entry.run.conclusion)) break
      }

      const latest = latestFinished(done, entry => box.has(entry))

      const detail =
        latest.failure === undefined
          ? undefined
          : yield* failureDetail(config, latest.failure, asking, now)

      const summary: Types.Mutable<BoxSummary> = {
        at: now,
        running: rows('admitted'),
        waiting: rows('waiting'),
        failed: latest.failed,
        box: ciBox(config, yield* files.host, listener)
      }

      if (latest.failure !== undefined) {
        summary.latestFailure = ciFailure(latest.failure, detail, facts)
      }

      return Option.some<BoxSummary>(summary)
    }).pipe(Effect.withSpan('box.summary'))

  const summary: BoxStatusOperations['summary'] = (gateTitle, gateFiles = []) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const known = yield* Ref.get(last)

        if (now - known.at < summaryEvery) return known.value

        const value = yield* compute(gateTitle, gateFiles)

        yield* Ref.set(last, { at: now, value })

        return value
      })
    )

  const operations: BoxStatusOperations = {
    summary,
    latest: (gateTitle, gateFiles = []) =>
      Effect.gen(function* () {
        const known = yield* Ref.get(last)

        if (known.at === Number.NEGATIVE_INFINITY) return yield* summary(gateTitle, gateFiles)

        const now = yield* Clock.currentTimeMillis
        const start = yield* Ref.modify(refreshing, busy => [!busy, true] as const)

        if (now - known.at >= summaryEvery && start) {
          yield* summary(gateTitle, gateFiles).pipe(
            Effect.ensuring(Ref.set(refreshing, false)),
            Effect.forkIn(scope)
          )
        } else if (start) {
          yield* Ref.set(refreshing, false)
        }

        return known.value
      }),
    tmEntries: tm,
    listenerQueue: Effect.map(files.listener, parseListenerQueue),
    gateStages: file =>
      Effect.sync(() => {
        const tip = tips.get(tipKey(file))

        return tip?.blob === undefined
          ? undefined
          : workflowJobs.get(`${file.repo}:${file.path}#${tip.blob}`)
      })
  }

  return operations
})

/** Over the box's files and `merge-queue`'s GitHub transport. */
export const BoxStatusLive = Layer.effect(BoxStatus)(makeBoxStatus)
