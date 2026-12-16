import { Effect, Option } from 'effect'
import type { LineCommit, QuarantineSourceOperations, WorkflowRunSummary } from '../quarantine.ts'

/** What the fake quarantine source knows: each branch's line, the runs, their artifacts' text. */
export type FakeQuarantineWorld = {
  readonly lines?: Readonly<Record<string, ReadonlyArray<LineCommit>>>
  /** None: the runs cannot be listed. */
  readonly runs?: ReadonlyArray<WorkflowRunSummary> | undefined
  /** Each run's `quarantine.json` text (its artifact live). */
  readonly lists?: ReadonlyMap<number, string>
  /** Runs whose artifact is live but cannot be downloaded. */
  readonly undownloadable?: ReadonlySet<number>
  readonly variables?: Readonly<Record<string, string>>
}

/** A quarantine source over `world`, every read of what it lacks none (as a failed read is). */
export const fakeQuarantineSource = (
  world: FakeQuarantineWorld = {}
): QuarantineSourceOperations => ({
  line: (_repo, branch) => Effect.succeed(Option.fromNullishOr(world.lines?.[branch])),
  runs: () => Effect.succeed(Option.fromNullishOr(world.runs)),
  hasArtifact: (_repo, run) =>
    Effect.succeed((world.lists?.has(run) ?? false) || (world.undownloadable?.has(run) ?? false)),
  download: (_repo, run) => Effect.succeed(Option.fromNullishOr(world.lists?.get(run))),
  variable: (_repo, name) => Effect.succeed(Option.fromNullishOr(world.variables?.[name]))
})
