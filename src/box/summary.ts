import { Clock, Context, Effect, Layer, Option, Ref, Schema, Semaphore } from 'effect'
import type { Types } from 'effect'
import type {
  BoxSummary,
  CiBox,
  CiFailure,
  CiListenerBudgets,
  CiRun,
  CiRunKey,
  WorkflowStage
} from '../api/box.ts'
import type { TmEntry } from '../api/status.ts'
import { GitHubRequestFailed, GitHubUnexpected } from '../github/errors.ts'
import type { GitHubError } from '../github/errors.ts'
import { GitHubTransport } from '../github/transport.ts'
import type { GitHubUsage } from '../github/transport.ts'
import { BoxFiles } from './files.ts'
import type { HostReading, MinterState } from './files.ts'
import {
  annotationsPath,
  boxJobs,
  eventOf,
  failedStep,
  failureCause,
  finishedListPath,
  isFailure,
  isLive,
  jobClass,
  jobListPath,
  listenerSets,
  parseAnnotations,
  parseJobList,
  parseRun,
  parseRunList,
  parseRunnerList,
  prOf,
  runClass,
  runListPath,
  runnerListPath,
  runningSince,
  runPath,
  runUrl,
  timeOf
} from './github.ts'
import type { BoxJob, BoxLabels, BoxRun, BoxRunner } from './github.ts'
import { tmEntries, tmStatuses } from './tm.ts'
import { contentsPath, parseContents, workflowStages } from './workflow.ts'
import { minterOwnSlots, parseEnv } from './env.ts'
import { parseMinterQueue } from './queue.ts'
import type { MinterHeartbeat, MinterQueueFile } from './queue.ts'
import { listenerDenial, listenerFresh, listenerRuns, parseListenerQueue } from './listener.ts'
import type { ListenerQueueFile } from './listener.ts'

// The box's CI for `GET /api/status` (moved from Panel's `src/lib/data/panel/ci.ts`). Box-local
// first: the minter's admission and its kept GitHub answers (it polls every 10-15 s with ETags:
// `merge-queue` asks GitHub nothing for them while it does), `/proc/pressure`, tm.sh's status
// files. GitHub itself only for what the minter never reads, each a conditional request through
// `merge-queue`'s transport (304s are free; the owner's quota is shared; the minter's ETag seeds a
// path it kept): finished runs (once a minute while someone looks), a failed run's jobs and
// annotations (once per run), a pull request run's number (once per run), a shown run's workflow
// file at its commit (its stages: once per file and commit); and, while the minter has not polled
// for a minute, the lists and the admitted runs' jobs it would have read.

/** The minter's settings read (`config.env`), with its defaults for the missing. */
export type MinterConfig = {
  readonly repos: ReadonlyArray<string>
  readonly slots: number
  /** The slots it answers itself (`minterOwnSlots`): 0 from box step 4d's split. */
  readonly ownSlots: number
  /** `CI_FULL_RUNS`, or what the minter admits now (`full-runs`: one under the memory guard). */
  readonly fullRuns: number
  readonly fastRuns: number
  readonly labels: BoxLabels
  /** Its runners' names start `<prefix>-` (`box-3-1796723928`). */
  readonly prefix: string
  /** The listener's runners' (`CI_LISTENER_PREFIX`: `boxl-14-1796860618`). */
  readonly listenerPrefix: string
}

const count = (value: string | undefined, fallback: number) => {
  const parsed = Number(value?.trim())

  return value !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

/** The minter's config and what it admits now; its own defaults where `config.env` is silent. */
export const minterConfig = (state: Pick<MinterState, 'config' | 'fullRuns'>): MinterConfig => {
  const env = parseEnv(state.config)
  const repos = (env.get('CI_REPOS') ?? env.get('CI_REPO') ?? '').split(/\s+/u).filter(Boolean)
  const configured = count(env.get('CI_FULL_RUNS'), 1)

  return {
    repos: repos.filter(repo => /^[\w.-]+\/[\w.-]+$/u.test(repo)),
    slots: count(env.get('CI_SLOTS'), 0),
    ownSlots: minterOwnSlots(env),
    // The minter writes `full-runs` only while configured past one: a stale file says nothing then.
    fullRuns: configured > 1 ? Math.min(configured, count(state.fullRuns, configured)) : configured,
    fastRuns: count(env.get('CI_FAST_RUNS'), 1),
    labels: {
      full: env.get('CI_DEMAND_LABEL') ?? 'box',
      light: env.get('CI_LIGHT_LABEL') ?? 'box-light',
      sets: listenerSets(
        (env.get('CI_LISTENER_REPOS') ?? '').split(/\s+/u).filter(Boolean),
        env.get('CI_LISTENER_SET_TAG') ?? ''
      )
    },
    prefix: env.get('CI_NAME_PREFIX') ?? 'box',
    listenerPrefix: env.get('CI_LISTENER_PREFIX') ?? 'boxl'
  }
}

const RunKeys = Schema.Array(Schema.Struct({ repo: Schema.String, id: Schema.Number }))

const decodeRunKeys = Schema.decodeUnknownOption(Schema.fromJsonString(RunKeys))

/** `admitted.json` / `skipped.json`: `[{ repo, id }]`; unreadable as none. */
export const parseRunKeys = (text: string): ReadonlyArray<CiRunKey> =>
  Option.getOrElse(decodeRunKeys(text), () => [])

const keyOf = (repo: string, id: number) => `${repo}#${id}`

/**
 * Admitted runs of a repository the minter no longer mints for (renamed, or dropped from
 * `CI_REPOS`): no runner of its will take their jobs, yet each holds a slot. It reflects
 * `config.env` as written: with no readable `CI_REPOS` it says nothing (a config `merge-queue`
 * cannot read is no evidence that every admitted run is stranded).
 */
export const strandedRuns = (admitted: ReadonlyArray<CiRunKey>, config: MinterConfig) =>
  config.repos.length === 0 ? [] : admitted.filter(key => !config.repos.includes(key.repo))

/** A run of the minter's lists with its jobs (none when they were never read). */
export type LiveRun = {
  readonly repo: string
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

const runPr = (repo: string, run: BoxRun, facts: RunFacts) =>
  prOf(run) ?? (eventOf(run) === 'pull_request' ? facts.pr(repo, run.id) : undefined)

const runTitle = (repo: string, run: BoxRun, pr: number | undefined, facts: RunFacts) =>
  (eventOf(run) === 'gate' && pr !== undefined ? facts.gateTitle(repo, pr) : undefined) ??
  run.display_title

const toCiRun = (
  live: LiveRun,
  jobs: ReadonlyArray<BoxJob>,
  labels: BoxLabels,
  facts: RunFacts
): CiRun | undefined => {
  const { repo, run } = live
  const runClassOf = runClass(jobs, labels)
  const startedAt = timeOf(run.run_started_at)

  if (runClassOf === undefined || startedAt === undefined) return undefined

  const pr = runPr(repo, run, facts)
  const since = runningSince(jobs, labels)

  const row: Types.Mutable<CiRun> = {
    repo,
    id: run.id,
    url: runUrl(repo, run),
    event: eventOf(run),
    branch: run.head_branch ?? '',
    title: runTitle(repo, run, pr, facts),
    class: runClassOf,
    startedAt,
    jobs: boxJobs(jobs, labels)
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

const byStart = (left: CiRun, right: CiRun) =>
  left.startedAt - right.startedAt || left.id - right.id

/**
 * The admitted runs (`running`, oldest first, each with its jobs on the box) and those waiting:
 * runs with a job for the box still queued or running, neither admitted nor skipped, oldest first
 * (the admission's own order). A run listed twice (it moved between lists) counts once.
 */
export const ciRuns = (
  live: ReadonlyArray<LiveRun>,
  admission: {
    readonly admitted: ReadonlyArray<CiRunKey>
    readonly skipped: ReadonlyArray<CiRunKey>
  },
  labels: BoxLabels,
  facts: RunFacts
) => {
  const admitted = new Set(admission.admitted.map(({ repo, id }) => keyOf(repo, id)))
  const skipped = new Set(admission.skipped.map(({ repo, id }) => keyOf(repo, id)))
  const seen = new Set<string>()
  const running: Array<CiRun> = []
  const waiting: Array<CiRun> = []

  for (const entry of live) {
    const key = keyOf(entry.repo, entry.run.id)

    if (seen.has(key) || entry.jobs === undefined) continue

    seen.add(key)

    const row = toCiRun(entry, entry.jobs, labels, facts)

    if (row === undefined) continue

    if (admitted.has(key)) {
      running.push(row)
    } else if (
      !skipped.has(key) &&
      entry.jobs.some(job => jobClass(job, labels) !== undefined && isLive(job))
    ) {
      waiting.push(row)
    }
  }

  return { running: running.toSorted(byStart), waiting: waiting.toSorted(byStart) }
}

/**
 * The machine's strip: slots running a job (the minter's runners GitHub calls busy, every
 * repository's) out of `CI_SLOTS`, the admitted runs by queue out of their caps (a stranded run
 * counted as full: it holds an admission, and its class is not known), the host's CPU and memory
 * pressure (`some`) and swap in use.
 */
export const ciBox = (
  config: MinterConfig,
  running: ReadonlyArray<CiRun>,
  stranded: ReadonlyArray<CiRunKey>,
  runners: ReadonlyArray<BoxRunner>,
  reading: HostReading,
  listener: Option.Option<ListenerQueueFile> = Option.none()
): CiBox => {
  const box: Types.Mutable<CiBox> = {
    slots: {
      used: runners.filter(
        runner =>
          runner.busy &&
          (runner.name.startsWith(`${config.prefix}-`) ||
            runner.name.startsWith(`${config.listenerPrefix}-`))
      ).length,
      cap: config.slots
    },
    full: {
      used: running.filter(run => run.class === 'full').length + stranded.length,
      cap: config.fullRuns
    },
    light: { used: running.filter(run => run.class === 'light').length, cap: config.fastRuns }
  }

  box.minterSlots = config.ownSlots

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

/** A finished run of one of the minter's repositories. */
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
   * The box's CI now; none off the box (no minter). Shared for 10 s by everyone asking.
   * `gateTitle` names a gated pull request's title (the gate run's own title is `verify`);
   * `gateFiles` the gate workflows whose stages to learn (`gateStages`).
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
  /** The minter's box queue and heartbeat and the listener's queue, read now, parsed. */
  readonly minterQueue: Effect.Effect<{
    readonly file: Option.Option<MinterQueueFile>
    readonly heartbeat: Option.Option<MinterHeartbeat>
    readonly listener: Option.Option<ListenerQueueFile>
    /** The slots the minter answers (`config.env`); none without it. */
    readonly minterSlots: Option.Option<number>
  }>
}

/** The box's CI, read from the minter's files and GitHub (moved from Panel). */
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

/** Kept answers older than this (the minter stopped polling) are read from GitHub instead. */
export const minterFresh = 60_000

/** Finished runs are read at most this often (only while someone looks). */
export const finishedEvery = 60_000

/** A gate workflow GitHub said is not at its branch's tip is asked for again after this long. */
export const tipGoneEvery = 10 * 60_000

/** One summary serves every asker for this long. */
export const summaryEvery = 10_000

const liveStatuses = ['queued', 'pending', 'in_progress'] as const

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
  // and its jobs as `merge-queue` read them itself (a run the minter has not read yet). A failed
  // read is kept as such until `finishedEvery` later, never retried on every summary.
  const prs = new Map<string, Lookup<number | undefined>>()
  const boxRuns = new Map<string, boolean>()
  const failures = new Map<string, FailureLookup>()
  const ownJobs = new Map<string, { readonly at: number; readonly body: Schema.Json }>()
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
   * One summary's way to GitHub: none while the minter backs off after a rate limit (the quota is
   * shared) or once the dashboard's share of `merge-queue`'s budget is used (each ask checks), else
   * a conditional read seeded with the minter's ETag for the path, so a first read of an unchanged
   * answer is free too. A failed or skipped read is none: the minter's kept answer stands in.
   */
  const asker = (state: MinterState, now: number) => {
    const minterAllows = state.backoffUntil === undefined || state.backoffUntil <= now

    const ask = (path: string) =>
      Effect.gen(function* () {
        if (!minterAllows || !(yield* shareLeft(now))) return Option.none<Schema.Json>()

        const kept = yield* files.answer(path)

        const seed = Option.flatMap(kept, ({ body, etag }) =>
          etag === undefined ? Option.none() : Option.some({ etag, body })
        )

        return yield* transport
          .request({ method: 'GET', path, seed: Option.getOrUndefined(seed) })
          .pipe(
            Effect.map(response => response.body),
            Effect.orElseSucceed(() => Option.none<Schema.Json>())
          )
      })

    // A read whose failure says whether to try again: GitHub's final word on the path (a 4xx but
    // a rate limit's 429, a body that is not the resource) is `gone`; one not asked, or failed in a
    // way that passes (no answer, a 5xx, a rate limit, the budget), `later`.
    const read = (path: string) =>
      Effect.gen(function* () {
        if (!minterAllows || !(yield* shareLeft(now))) return later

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

    return { minterAllows, ask, read }
  }

  type Ask = ReturnType<typeof asker>['ask']

  type Read = ReturnType<typeof asker>['read']

  const kept = (path: string) =>
    Effect.map(files.answer(path), answer => Option.map(answer, ({ body }) => body))

  /** The minter's answer while it polls; else GitHub's, the minter's when GitHub has none. */
  const answer = (path: string, fresh: boolean, ask: Ask) =>
    fresh ? kept(path) : ask(path).pipe(Effect.filterOrElse(Option.isSome, () => kept(path)))

  const liveRuns = (
    config: MinterConfig,
    admitted: ReadonlyArray<CiRunKey>,
    fresh: boolean,
    ask: Ask,
    now: number,
    listened: ReadonlySet<string> = new Set()
  ) =>
    Effect.gen(function* () {
      const isAdmitted = (repo: string, id: number) =>
        admitted.some(key => key.repo === repo && key.id === id)

      // The minter's jobs of a run while it polls (and of a waiting run always: they only place it
      // in the queue); an admitted run's from GitHub once it stopped. A run the minter has not
      // read (queued after its last poll) is read from GitHub, again at most once a minute.
      const jobsOf = (repo: string, run: BoxRun) =>
        Effect.gen(function* () {
          const path = jobListPath(repo, run.id, run.run_attempt)
          const minters = yield* kept(path)

          // A run the listener holds the minter read once and no longer (its jobs ask for no label
          // of the minter's): its jobs from GitHub, at most once a minute.
          if (
            Option.isSome(minters) &&
            (fresh || !isAdmitted(repo, run.id)) &&
            !listened.has(keyOf(repo, run.id))
          ) {
            return Option.getOrUndefined(parseJobList(minters.value))
          }

          const key = keyOf(repo, run.id)
          const own = ownJobs.get(key)

          if (Option.isNone(minters) && own !== undefined && now - own.at < finishedEvery) {
            return Option.getOrUndefined(parseJobList(own.body))
          }

          const read = yield* ask(path)

          if (Option.isSome(read)) remember(ownJobs, key, { at: now, body: read.value })

          const body = Option.isSome(read)
            ? read
            : Option.orElse(minters, () => Option.fromNullishOr(own?.body))

          return Option.getOrUndefined(Option.flatMap(body, parseJobList))
        })

      const perRepo = yield* Effect.forEach(
        config.repos,
        repo =>
          Effect.gen(function* () {
            const lists = yield* Effect.forEach(liveStatuses, status =>
              answer(runListPath(repo, status), fresh, ask)
            )

            const runs = lists.flatMap(body =>
              Option.getOrElse(Option.flatMap(body, parseRunList), () => [])
            )

            const listed = new Set(runs.map(run => run.id))

            // An admitted run GitHub's lists left out for a moment: the minter read it alone.
            const missing = yield* Effect.forEach(
              admitted.filter(key => key.repo === repo && !listed.has(key.id)),
              key =>
                Effect.map(answer(runPath(repo, key.id), fresh, ask), body =>
                  Option.toArray(Option.flatMap(body, parseRun)).filter(
                    run => run.status !== 'completed'
                  )
                )
            )

            return yield* Effect.forEach([...runs, ...missing.flat()], run =>
              Effect.map(jobsOf(repo, run), (jobs): LiveRun => ({ repo, run, jobs }))
            )
          }),
        { concurrency: 2 }
      )

      return perRepo.flat()
    })

  /**
   * The pull request of each pull request run shown: read once (the minter's answer when it kept
   * one); a run with none remembered as such, a failed read tried again a minute later.
   */
  const learnPrs = (shown: ReadonlyArray<CiRun>, ask: Ask, now: number) =>
    Effect.forEach(
      shown.filter(
        row =>
          row.event === 'pull_request' &&
          row.pr === undefined &&
          !answered(prs.get(keyOf(row.repo, row.id)), now)
      ),
      row =>
        Effect.gen(function* () {
          const path = runPath(row.repo, row.id)
          const minters = Option.flatMap(yield* kept(path), parseRun)

          const read = Option.isSome(minters) ? minters : Option.flatMap(yield* ask(path), parseRun)

          remember(
            prs,
            keyOf(row.repo, row.id),
            Option.match(read, {
              onNone: (): Lookup<number | undefined> => ({ retryAt: now + finishedEvery }),
              onSome: value => ({ value: value.pull_requests?.[0]?.number })
            })
          )
        }),
      { concurrency: 2, discard: true }
    )

  /**
   * The workflow file of each run shown, at its commit: read once (in the dashboard's share of the
   * budget, through `read`). GitHub's final word (no such file, one too large to send, 1 MB and
   * up: `encoding` none) is kept as no stages; a read that may pass is tried again a minute later.
   */
  const learnStages = (
    live: ReadonlyArray<LiveRun>,
    shown: ReadonlyArray<CiRun>,
    read: Read,
    now: number
  ) => {
    const keys = new Set(shown.map(row => keyOf(row.repo, row.id)))
    // One read per file and commit, however many runs share them.
    const asked = new Set<string>()

    return Effect.forEach(
      live.filter(({ repo, run }) => {
        const key = workflowKey(repo, run)

        if (
          !keys.has(keyOf(repo, run.id)) ||
          key === undefined ||
          asked.has(key) ||
          answered(workflowBlobs.get(key), now)
        ) {
          return false
        }

        asked.add(key)

        return true
      }),
      ({ repo, run }) =>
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

  const runners = (config: MinterConfig, fresh: boolean, ask: Ask) =>
    Effect.map(
      Effect.forEach(config.repos, repo => answer(runnerListPath(repo), fresh, ask), {
        concurrency: 2
      }),
      bodies =>
        bodies.flatMap(body => Option.getOrElse(Option.flatMap(body, parseRunnerList), () => []))
    )

  /** Whether a finished run ran on the box: seen so live, else the minter's kept jobs of it. */
  const isBoxRun = (config: MinterConfig) => (entry: FinishedRun) =>
    Effect.gen(function* () {
      const key = keyOf(entry.repo, entry.run.id)
      const known = boxRuns.get(key)

      if (known !== undefined) return known

      const jobs = Option.flatMap(
        yield* kept(jobListPath(entry.repo, entry.run.id, entry.run.run_attempt)),
        parseJobList
      )

      const box = Option.match(jobs, {
        onNone: () => false,
        onSome: list => runClass(list, config.labels) !== undefined
      })

      remember(boxRuns, key, box)

      return box
    })

  /**
   * Each repository's latest finished runs, at most once a minute (none asked while GitHub may
   * not be); a failed read keeps its last.
   */
  const finishedRuns = (config: MinterConfig, now: number, ask: Ask, allowed: boolean) =>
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
  const failureDetail = (config: MinterConfig, entry: FinishedRun, ask: Ask, now: number) =>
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
      const minter = yield* files.minter

      if (Option.isNone(minter)) return Option.none<BoxSummary>()

      const now = yield* Clock.currentTimeMillis
      const state = minter.value
      const config = minterConfig(state)
      const fresh = state.polledAt !== undefined && now - state.polledAt < minterFresh
      const { minterAllows, ask, read } = asker(state, now)
      const allowed = minterAllows && (yield* shareLeft(now))
      const admitted = parseRunKeys(state.admitted)
      const skipped = parseRunKeys(state.skipped)
      // The listener's runs (web's, from step 3): admitted once a job of theirs has a runner; a
      // stopped listener's last queue (stale) is no evidence: none.
      const listenerQueue = parseListenerQueue((yield* files.queue).listener)

      const held = listenerRuns(
        listenerFresh(listenerQueue, now) ? listenerQueue : Option.none<ListenerQueueFile>()
      )

      const listened = new Set(held.map(run => keyOf(run.repo, run.id)))

      const holding = held
        .filter(run => run.state === 'admitted')
        .map(run => ({ repo: run.repo, id: run.id }))

      const live = yield* liveRuns(config, admitted, fresh, ask, now, listened)
      const tmShown = yield* tm

      for (const { repo, run, jobs } of live) {
        if (jobs !== undefined && runClass(jobs, config.labels) !== undefined) {
          remember(boxRuns, keyOf(repo, run.id), true)
        }
      }

      const facts: RunFacts = {
        pr: (repo, id) => {
          const lookup = prs.get(keyOf(repo, id))

          return lookup !== undefined && 'value' in lookup ? lookup.value : undefined
        },
        stages: stagesOf,
        gateTitle: (repo, pr) =>
          gateTitle(repo, pr) ??
          tmShown.find(entry => entry.repo === repo && entry.pr === pr)?.title
      }

      const admission = { admitted: [...admitted, ...holding], skipped }
      const shown = ciRuns(live, admission, config.labels, facts)

      yield* learnPrs([...shown.running, ...shown.waiting], ask, now)
      yield* learnStages(live, [...shown.running, ...shown.waiting], read, now)
      yield* learnTips(gateFiles, read, now)

      const { running, waiting } = ciRuns(live, admission, config.labels, facts)
      const done = yield* finishedRuns(config, now, ask, allowed)
      const isBox = isBoxRun(config)
      const box = new Set<FinishedRun>()

      for (const entry of done) {
        if (yield* isBox(entry)) box.add(entry)
      }

      const latest = latestFinished(done, entry => box.has(entry))

      const detail =
        latest.failure === undefined
          ? undefined
          : yield* failureDetail(config, latest.failure, ask, now)

      const stranded = strandedRuns(admitted, config)
      const slots = yield* runners(config, fresh, ask)

      const withDecision = (run: CiRun) => {
        const denial = listenerDenial(listenerQueue, now, run.repo, run.id)

        return denial === undefined ? run : { ...run, denial }
      }

      const summary: Types.Mutable<BoxSummary> = {
        at: now,
        running: running.map(withDecision),
        waiting: waiting.map(withDecision),
        failed: latest.failed,
        // The minter's caps count its own runs (the listener's are budgeted by class there).
        box: ciBox(
          config,
          running.filter(run => !listened.has(keyOf(run.repo, run.id))),
          stranded,
          slots,
          yield* files.host,
          listenerFresh(listenerQueue, now) ? listenerQueue : Option.none<ListenerQueueFile>()
        ),
        stranded
      }

      if (state.polledAt !== undefined) summary.polledAt = state.polledAt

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
    minterQueue: Effect.map(files.queue, parseMinterQueue),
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
