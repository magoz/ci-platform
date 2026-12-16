import { Context, Schema } from 'effect'
import type { Effect } from 'effect'

export const RunId = Schema.String.check(Schema.isPattern(/^run-\d{13}-[a-f0-9]{32}$/u)).pipe(
  Schema.brand('RunId')
)

export type RunId = typeof RunId.Type

// Only the submitting process knows the checkout. The worker receives a sealed archive by id,
// never a host path, repository, credential, Docker option or workflow from GitHub.
export const Job = Schema.Struct({
  id: RunId,
  // Absent means offline Docker, including requests from before slot support.
  box: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u))),
  sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  script: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
})

export type Job = typeof Job.Type

export const Result = Schema.Union([
  Schema.Struct({ state: Schema.Literal('finished'), code: Schema.Int }),
  Schema.Struct({ state: Schema.Literal('failed'), message: Schema.String }),
  Schema.Struct({ state: Schema.Literal('cancelled') })
])

export type Result = typeof Result.Type

export class RunnerError extends Schema.TaggedError<RunnerError>()('RunnerError', {
  message: Schema.String
}) {}

export class Executor extends Context.Service<
  Executor,
  {
    readonly execute: (job: Job) => Effect.Effect<number, RunnerError>
    readonly cleanup: (id: RunId) => Effect.Effect<void, RunnerError>
    readonly logs: (id: RunId) => Effect.Effect<string, RunnerError>
  }
>()('@ci/Executor') {}

export class SlotExecutor extends Context.Service<SlotExecutor, typeof Executor.Service>()(
  '@ci/SlotExecutor'
) {}
