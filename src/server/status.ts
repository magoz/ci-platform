import { Option } from 'effect'
import type { Types } from 'effect'
import type { StatusEntry, ViewOutcome, ViewStage } from '../api/status.ts'
import { deployPassed } from '../gate/deploy.ts'
import { GateOutcome, Verification } from '../gate/model.ts'
import type { GateStage } from '../gate/model.ts'
import { DeployWatch, EntryState } from '../queue/entry.ts'
import type { Entry } from '../queue/entry.ts'
import type { QueuesState } from '../queue/queues.ts'

/** How long an ended entry stays in the status (Panel's view keeps them as long). */
export const endedShownFor = 60 * 60_000

// The gate's stages as Panel names them.
const viewOf = (stage: GateStage): ViewStage => {
  if (stage === 'queued') return 'waiting'

  if (stage === 'merged' || stage === 'deploy') return stage

  return 'gate'
}

type View = { readonly stage: ViewStage; readonly outcome: ViewOutcome }

const view = (stage: ViewStage, outcome: ViewOutcome): View => ({ stage, outcome })

const mergedView = (entry: Entry): View => {
  if (entry.deploy === null) return view('merged', 'passed')

  return DeployWatch.match(entry.deploy, {
    Watching: () => view('deploy', 'active'),
    Watched: ({ outcome }) =>
      deployPassed(outcome)
        ? view(outcome.smoke === 'none' ? 'deploy' : 'smoke', 'passed')
        : view('deploy', 'failed')
  })
}

/** Panel's stage and outcome of an entry. */
export const viewState = (entry: Entry): View =>
  EntryState.match(entry.state, {
    Waiting: () => view('waiting', 'active'),
    Running: () => view(entry.stage === 'merged' ? 'merged' : 'gate', 'active'),
    Cancelled: () => view(viewOf(entry.stage), 'stopped'),
    Ended: ({ outcome }) =>
      GateOutcome.match(outcome, {
        Merged: () => mergedView(entry),
        DryPassed: () => view('gate', 'passed'),
        Refused: () => view('gate', 'failed'),
        Failed: ({ stage }) => view(viewOf(stage), 'failed')
      })
  })

const mergedDetail = (entry: Entry, verification: Verification) => {
  const deploy =
    entry.deploy !== null && DeployWatch.guards.Watched(entry.deploy)
      ? Option.some(`deploy: ${entry.deploy.outcome.detail}`)
      : Option.none()

  const checked = Verification.match(verification, {
    Verified: () => Option.none<string>(),
    TreeMismatch: ({ landed, gated }) =>
      Option.some(`TREE MISMATCH: the squash's tree ${landed} is not the gated ${gated}`),
    BaseMismatch: ({ landed, gated }) =>
      Option.some(
        [
          `LANDED ON ANOTHER BASE: the squash's parent ${landed ?? '(none)'} is not the`,
          `gated ${gated}`
        ].join(' ')
      ),
    Unverified: ({ reason }) => Option.some(`unverified: ${reason}`)
  })

  const said = [checked, deploy].flatMap(Option.toArray)

  return said.length === 0 ? Option.none() : Option.some(said.join('; '))
}

/** What failed, or the last thing the gate said. */
export const viewDetail = (entry: Entry, lastLine: string | undefined) =>
  EntryState.match(entry.state, {
    Waiting: () => Option.fromNullishOr(lastLine),
    Running: () => Option.fromNullishOr(lastLine),
    Cancelled: ({ detail }) => Option.some(detail),
    Ended: ({ outcome }) =>
      GateOutcome.match(outcome, {
        Merged: ({ verification }) => mergedDetail(entry, verification),
        DryPassed: ({ title }) => Option.some(`dry: would merge as ${title}`),
        Refused: ({ reason, detail }) => Option.some(`${reason}: ${detail}`),
        Failed: ({ detail }) => Option.some(detail)
      })
  })

const stateName = (entry: Entry) =>
  EntryState.match(entry.state, {
    Waiting: () => 'waiting' as const,
    Running: () => 'running' as const,
    Ended: () => 'ended' as const,
    Cancelled: () => 'cancelled' as const
  })

/** One entry as the status shows it; `position` while it waits. */
export const viewEntry = (
  entry: Entry,
  position: Option.Option<number>,
  lastLine: string | undefined
): StatusEntry => {
  const { stage, outcome } = viewState(entry)
  const detail = viewDetail(entry, lastLine)
  const { facts, request } = entry

  const stageAt =
    entry.deploy === null
      ? entry.stageAt
      : DeployWatch.match(entry.deploy, {
          Watching: ({ since }) => since,
          Watched: ({ endedAt }) => endedAt
        })

  const deployRun =
    entry.deploy === null
      ? undefined
      : DeployWatch.match(entry.deploy, {
          Watching: ({ run }) => run ?? undefined,
          Watched: ({ outcome: deployed }) => deployed.run ?? undefined
        })

  const result = EntryState.guards.Ended(entry.state) ? entry.state.outcome : undefined

  // The optional fields are left out, not sent as null, when there is nothing to say.
  const view: Types.Mutable<StatusEntry> = {
    pr: request.pr,
    stage,
    outcome,
    startedAt: entry.enqueuedAt,
    stageAt,
    updatedAt: entry.updatedAt,
    dry: request.dry,
    id: entry.id,
    repo: request.repo,
    source: 'merge-queue',
    head: request.head,
    lane: entry.lane,
    state: stateName(entry),
    gateStage: entry.stage
  }

  if (facts.title !== undefined) view.title = facts.title

  if (Option.isSome(detail)) view.detail = detail.value

  if (facts.gateRun !== undefined) view.gateRun = facts.gateRun

  if (deployRun !== undefined) view.deployRun = deployRun

  if (Option.isSome(position)) view.position = position.value

  if (result !== undefined) view.result = result

  if (entry.deploy !== null) view.deploy = entry.deploy

  if (entry.history !== undefined && entry.history.length > 0) view.history = entry.history

  if (facts.requiredChecks !== undefined && facts.requiredChecks.length > 0) {
    view.requiredChecks = facts.requiredChecks.map(({ name, state, detail }) =>
      detail === undefined ? { name, state } : { name, state, detail }
    )
  }

  return view
}

/**
 * Each repository's queue as the status shows it, one row per pull request: the entry gating, those
 * waiting in their order, the merged ones whose deploy is still watched, then those that ended
 * within `endedShownFor` of `now`, newest first, live ones before dry ones. A pull request shows
 * only its first row in that order, so a dry gate (or a failed entry) gives way to the PR's live or
 * newer entry; every entry stays in the store and its log.
 */
export const viewQueues = (
  state: QueuesState,
  now: number
): ReadonlyArray<{ readonly repo: string; readonly entries: ReadonlyArray<StatusEntry> }> =>
  [...state.queues.values()].map(queue => {
    const entries = [...state.entries.values()].filter(entry => entry.request.repo === queue.repo)
    const line = (entry: Entry) => state.lastLines.get(entry.id)

    const running = entries.filter(entry => queue.running?.id === entry.id)

    const waiting = queue.waiting.flatMap((place, at) => {
      const entry = state.entries.get(place.id)

      return entry === undefined ? [] : [viewEntry(entry, Option.some(at + 1), line(entry))]
    })

    const watching = entries.filter(
      entry =>
        EntryState.guards.Ended(entry.state) &&
        entry.deploy !== null &&
        DeployWatch.guards.Watching(entry.deploy)
    )

    const ended = entries
      .filter(
        entry =>
          (EntryState.guards.Ended(entry.state) || EntryState.guards.Cancelled(entry.state)) &&
          !watching.includes(entry) &&
          now - entry.updatedAt <= endedShownFor
      )
      .toSorted(
        (left, right) =>
          Number(left.request.dry) - Number(right.request.dry) || right.updatedAt - left.updatedAt
      )

    const rows = [
      ...running.map(entry => viewEntry(entry, Option.none(), line(entry))),
      ...waiting,
      ...watching.map(entry => viewEntry(entry, Option.none(), line(entry))),
      ...ended.map(entry => viewEntry(entry, Option.none(), line(entry)))
    ]

    return {
      repo: queue.repo,
      entries: rows.filter((row, at) => rows.findIndex(other => other.pr === row.pr) === at)
    }
  })
