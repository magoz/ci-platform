import { Schema } from 'effect'
import { DeployOutcome } from '../gate/deploy.ts'
import { GateFacts, GateOutcome, GateStage } from '../gate/model.ts'
import { GateRequest } from '../gate/request.ts'
import type { RepoName } from '../github/types.ts'
import { QueueLane } from './order.ts'

/**
 * Where an entry is in its queue: waiting its turn, gating (since when), ended with the gate's
 * outcome, or cancelled before it could end (by its id, never by a restart: a restart resumes).
 */
export const EntryState = Schema.TaggedUnion({
  Waiting: {},
  Running: { startedAt: Schema.Number },
  Ended: { endedAt: Schema.Number, outcome: GateOutcome },
  Cancelled: { endedAt: Schema.Number, detail: Schema.String }
})

export type EntryState = typeof EntryState.Type

/**
 * The deploy watch of a merged entry (`--watch-deploy`), a task of its own once the queue moved
 * on: watching (main's push run, once found, kept for a resume), or watched, with how it went.
 */
export const DeployWatch = Schema.TaggedUnion({
  Watching: { since: Schema.Number, run: Schema.NullOr(Schema.Int) },
  Watched: { endedAt: Schema.Number, outcome: DeployOutcome }
})

export type DeployWatch = typeof DeployWatch.Type

/** One thing that happened to an entry (`queued again after …`, `restarted: its gate resumed`). */
export const EntryEvent = Schema.Struct({
  /** Epoch ms. */
  at: Schema.Number,
  what: Schema.String
})

export type EntryEvent = typeof EntryEvent.Type

/** An entry keeps this many events at most: its first (how it was queued), then the latest. */
export const historyCap = 12

/** An event's words at most this long (a failure's detail is cut, its log keeps it whole). */
const eventWidth = 160

/** `entry` with `what` happened `at`, its history capped (`historyCap`). */
export const withEvent = <E extends { readonly history?: ReadonlyArray<EntryEvent> }>(
  entry: E,
  at: number,
  what: string
): E => {
  const event = { at, what: what.length > eventWidth ? `${what.slice(0, eventWidth - 1)}…` : what }
  const history = [...(entry.history ?? []), event]
  const [first, ...rest] = history

  return {
    ...entry,
    history:
      first === undefined || history.length <= historyCap
        ? history
        : [first, ...rest.slice(rest.length - (historyCap - 1))]
  }
}

/** How a gate ended, in a few words (an event's). */
export const outcomeWords = (outcome: GateOutcome) =>
  GateOutcome.match(outcome, {
    Merged: ({ sha }) => `merged as ${sha.slice(0, 7)}`,
    DryPassed: () => 'dry gate passed',
    Refused: ({ reason, detail }) => `refused (${reason}): ${detail}`,
    Failed: ({ stage, detail }) => `failed at ${stage}: ${detail}`
  })

/**
 * One merge request in a repository's queue, as the service keeps it (`entries/<repo>/<id>` in the
 * `Store`, its log beside it): the request, its lane, its gate's stage and facts (what a resume
 * needs), its state and its deploy watch. Written after every change.
 */
export const Entry = Schema.Struct({
  id: Schema.String,
  request: GateRequest,
  lane: QueueLane,
  /** Unused, always null: the minter's classes come from hints, not from here (ADR 0002). */
  boxPriority: Schema.NullOr(Schema.String),
  enqueuedAt: Schema.Number,
  stage: GateStage,
  /** When the entry entered its stage, epoch ms. */
  stageAt: Schema.Number,
  updatedAt: Schema.Number,
  facts: GateFacts,
  state: EntryState,
  deploy: Schema.NullOr(DeployWatch),
  /** What happened to it, oldest first (`withEvent`); absent from entries written before it. */
  history: Schema.optionalKey(Schema.Array(EntryEvent))
})

export type Entry = typeof Entry.Type

/**
 * An entry's id: its repository's name, its pull request and when it was queued (base 36), so a
 * person can read it (`web-832-mj4k2x1c`) and no two entries share one.
 */
export const entryId = (repo: RepoName, pr: number, at: number) =>
  `${repo.split('/')[1] ?? repo}-${pr}-${at.toString(36)}`

/** Where the entries of `repo` are kept in the `Store`. */
export const entriesFolder = (repo: RepoName) => `entries/${repo}`

/** Where an entry of `repo` is kept. */
export const entryKey = (repo: RepoName, id: string) => `${entriesFolder(repo)}/${id}`

/** Where the order of `repo`'s queue is kept. */
export const queueKey = (repo: RepoName) => `queues/${repo}`

/** Whether the entry still holds its queue's place: waiting or gating. */
export const isLive = (entry: Entry) =>
  EntryState.guards.Waiting(entry.state) || EntryState.guards.Running(entry.state)
