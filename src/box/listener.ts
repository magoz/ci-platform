import { Option, Schema } from 'effect'
import type { CiJob } from '../api/box.ts'

/**
 * The box's scale-set listener (box `ci-runner/ci-runner.md`, § The listener): from step 3 it
 * serves web's runs (`BOX_POOL=listener`), the minter the other repositories'. It writes its own
 * queue, `$XDG_RUNTIME_DIR/box-listener/queue.json` (version 2; the minter's is version 1): per
 * class (`gate`, `normal`, `tail`, `light`, one scale set each a repository) the jobs assigned and
 * waiting for a runner, starting (a runner on its way) and running, at least every 10 s (`at`). A
 * run it lists is one the minter never will (its jobs ask for a set's label, which no runner of the
 * minter's carries), so `merge-queue` reads its runs here: admitted once a job of it has a runner,
 * else waiting.
 */

const ListenerJob = Schema.Struct({
  repo: Schema.String,
  run: Schema.Number,
  job: Schema.String,
  class: Schema.String,
  set: Schema.String,
  firstSeen: Schema.String,
  wait: Schema.optionalKey(Schema.String),
  runner: Schema.optionalKey(Schema.String),
  slot: Schema.optionalKey(Schema.Number),
  placeholder: Schema.optionalKey(Schema.Boolean)
})

type ListenerJob = typeof ListenerJob.Type

const ListenerClass = Schema.Struct({
  assigned: Schema.Array(ListenerJob),
  starting: Schema.Array(ListenerJob),
  running: Schema.Array(ListenerJob)
})

/** `queue.json`, version 2 (the parts read here). */
export const ListenerQueueFile = Schema.Struct({
  version: Schema.Literal(2),
  apiCacheHits: Schema.optionalKey(Schema.Number),
  apiCacheReads: Schema.optionalKey(Schema.Number),
  history: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        waitSeconds: Schema.Number,
        wallSeconds: Schema.Number
      })
    )
  ),
  at: Schema.Number,
  /**
   * The repositories it serves (shown, not judged by: a gate run's own job labels say whose it is,
   * `poolOf`); an older listener (before box #12) leaves it out: none known.
   */
  repos: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The repositories it left out (their client or a scale set failed: not in the App's
   * installation, GitHub down for them), each with why (its error); an older listener (before box
   * #17) leaves it out: none.
   */
  skipped: Schema.optionalKey(
    Schema.Array(Schema.Struct({ repo: Schema.String, why: Schema.String }))
  ),
  classes: Schema.Record(Schema.String, ListenerClass),
  /** Its slots, budgets and the runners each class holds; an older listener's may lack some. */
  slots: Schema.optionalKey(
    Schema.Struct({
      budgets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
      used: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number))
    })
  )
})

export type ListenerQueueFile = typeof ListenerQueueFile.Type

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ListenerQueueFile))

/** The listener's queue.json, parsed; none when missing or unreadable (another version too). */
export const parseListenerQueue = (text: Option.Option<string>) => Option.flatMap(text, decode)

/**
 * A queue older than this is a listener that stopped: it writes the file at least every 10 s, so
 * a minute is six missed writes.
 */
export const listenerStale = 60_000

/** Whether the listener wrote its queue lately (it runs). */
export const listenerFresh = (file: Option.Option<ListenerQueueFile>, now: number) =>
  Option.exists(file, found => now - found.at * 1000 <= listenerStale)

/** Only explicit policy decisions on a currently assigned job can stop a gate. */
export const listenerDenial = (
  file: Option.Option<ListenerQueueFile>,
  now: number,
  repo: string,
  id: number
) => {
  if (Option.isNone(file) || !listenerFresh(file, now) || file.value.at * 1000 > now)
    return undefined

  for (const group of Object.values(file.value.classes)) {
    for (const job of group.assigned) {
      if (job.repo !== repo || job.run !== id || job.placeholder) continue

      if (job.wait === 'denied:workflow')
        return 'runner denied: untrusted workflow run (check actor, repository and commit author)'

      if (job.wait === 'denied:repository')
        return 'runner denied: repository access policy (check collaborators and fork settings)'
    }
  }

  return undefined
}

/**
 * Why the listener left the repository out (its `skipped`: its sets cannot be made), while its
 * queue is fresh (`listenerFresh`: it runs, and says so now); none else. A repository it left out
 * is not in its `repos`, yet its runs ask for its sets: their gates stall on the listener.
 */
export const listenerLeftOut = (
  file: Option.Option<ListenerQueueFile>,
  repo: string,
  now: number
) =>
  Option.flatMap(
    Option.filter(file, found => listenerFresh(Option.some(found), now)),
    found => Option.fromUndefinedOr((found.skipped ?? []).find(each => each.repo === repo))
  ).pipe(Option.map(each => each.why))

/**
 * A run as the listener holds it: `admitted` once a job of it has a runner (starting or running),
 * else `waiting`; its jobs on the box (a waiting job `queued`, a starting one `queued` too: its
 * runner sets up, a running one `running`), its class (its highest job's: `gate`, then `normal`,
 * `tail`, `light`), and when the listener first saw it.
 */
export type ListenerRun = {
  readonly repo: string
  readonly id: number
  readonly state: 'admitted' | 'waiting'
  readonly class: string
  /** Light when every job of it is a light one (web's fast tier), else full. */
  readonly lane: 'full' | 'light'
  readonly jobs: ReadonlyArray<CiJob>
  /** The listener's first sight of a job of it, epoch ms. */
  readonly firstSeen: number
}

const classRank = ['gate', 'normal', 'tail', 'light']

const rankOf = (value: string) => {
  const at = classRank.indexOf(value)

  return at === -1 ? classRank.length : at
}

/** The listener's runs, the admitted first, each kind in its first sight's order. */
export const listenerRuns = (
  file: Option.Option<ListenerQueueFile>
): ReadonlyArray<ListenerRun> => {
  if (Option.isNone(file)) return []

  type Seen = { job: ListenerJob; state: CiJob['state']; held: boolean }

  const byRun = new Map<string, Array<Seen>>()

  for (const each of Object.values(file.value.classes)) {
    const add = (job: ListenerJob, state: CiJob['state'], held: boolean) => {
      // A placeholder (a job its set counts that no message named) has no run to show.
      if (job.placeholder === true || job.run === 0) return

      const key = `${job.repo}#${job.run}`

      byRun.set(key, [...(byRun.get(key) ?? []), { job, state, held }])
    }

    for (const job of each.assigned) add(job, 'queued', false)

    for (const job of each.starting) add(job, 'queued', true)

    for (const job of each.running) add(job, 'running', true)
  }

  const runs = [...byRun.values()].flatMap((seen): ReadonlyArray<ListenerRun> => {
    const first = seen[0]

    if (first === undefined) return []

    const classes = seen.map(each => each.job.class).toSorted((a, b) => rankOf(a) - rankOf(b))
    const firstSeen = Math.min(...seen.map(each => Date.parse(each.job.firstSeen)))

    return [
      {
        repo: first.job.repo,
        id: first.job.run,
        state: seen.some(each => each.held) ? 'admitted' : 'waiting',
        class: classes[0] ?? 'normal',
        lane: seen.every(each => each.job.class === 'light') ? 'light' : 'full',
        jobs: seen
          .toSorted((a, b) => a.job.job.localeCompare(b.job.job))
          .map(each => ({ name: each.job.job, state: each.state })),
        firstSeen: Number.isFinite(firstSeen) ? firstSeen : 0
      }
    ]
  })

  return runs.toSorted(
    (left, right) =>
      (left.state === right.state ? 0 : left.state === 'admitted' ? -1 : 1) ||
      rankOf(left.class) - rankOf(right.class) ||
      left.firstSeen - right.firstSeen ||
      left.id - right.id
  )
}

/**
 * A listener run's class in the box queue's names (the minter's `CI_PRIORITY`): a gate run is
 * `release`, as the minter calls a gate's; the rest `other`.
 */
export const queueClassOf = (run: ListenerRun) => (run.class === 'gate' ? 'release' : 'other')
