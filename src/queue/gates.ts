import { Context, Effect, Layer, Option } from 'effect'
import type { Git } from '../git/git.ts'
import { GitHub } from '../github/api.ts'
import type { Sha } from '../github/types.ts'
import { defaultRepoConfig, readRepoConfig } from '../gate/config.ts'
import { watchDeploy } from '../gate/deploy.ts'
import type { DeployOutcome } from '../gate/deploy.ts'
import { GateEnv } from '../gate/env.ts'
import type { QuarantineSource } from '../gate/quarantine.ts'
import { cleanupGate, runGate } from '../gate/gate.ts'
import { parity } from '../gate/parity.ts'
import type { ParityReport } from '../gate/parity.ts'
import { Journal } from '../gate/journal.ts'
import type { JournalOperations } from '../gate/journal.ts'
import type { GateOutcome } from '../gate/model.ts'
import type { GateRequest } from '../gate/request.ts'

/** Each operation is given the entry's journal: its facts, its stage and its log. */
export type GatesOperations = {
  /** One gate, to its outcome (never fails); interrupted, it leaves everything for a resume. */
  readonly run: (request: GateRequest, journal: JournalOperations) => Effect.Effect<GateOutcome>
  /** A cancelled gate's cleanup: its gate run cancelled, its gate branch deleted. */
  readonly cleanup: (request: GateRequest, journal: JournalOperations) => Effect.Effect<void>
  /**
   * The deploy watch of a merged entry: main's push run of `sha` (`known` once found, `onRun`
   * told when it is), never cancelled; never fails.
   */
  readonly watchDeploy: (
    request: GateRequest,
    journal: JournalOperations,
    sha: Sha,
    known: Option.Option<number>,
    onRun: (run: number) => Effect.Effect<void>
  ) => Effect.Effect<DeployOutcome>
  /**
   * The pull request's title as GitHub has it now, for the status from the moment it is queued
   * (the gate reads it again when it prepares); none when GitHub cannot say.
   */
  readonly title: (request: GateRequest) => Effect.Effect<Option.Option<string>>
  /** A dry gate's parity with tm.sh's gate of the same pull request (`tmRun`: tm.sh's run). */
  readonly parity: (
    request: GateRequest,
    journal: JournalOperations,
    dry: DryOutcome,
    tmRun: Option.Option<number>
  ) => Effect.Effect<ParityReport>
}

/** A dry gate's outcome. */
export type DryOutcome = Extract<GateOutcome, { readonly _tag: 'DryPassed' }>

/**
 * What the queues run: the gate pipeline (`src/gate/`) over GitHub, git and the gate's
 * environment, each entry with its own `Journal`. The queue tests give a scripted one.
 */
export class Gates extends Context.Service<Gates, GatesOperations>()('@merge-queue/Gates') {}

/** The gate pipeline, with the services it needs captured once. */
export const GatesLive = Layer.effect(Gates)(
  Effect.gen(function* () {
    const context = yield* Effect.context<GitHub | Git | GateEnv | QuarantineSource>()

    const operations: GatesOperations = {
      run: (request, journal) =>
        runGate(request).pipe(
          Effect.provideService(Journal, journal),
          Effect.provideContext(context)
        ),
      cleanup: (request, journal) =>
        cleanupGate(request).pipe(
          Effect.provideService(Journal, journal),
          Effect.provideContext(context)
        ),
      watchDeploy: (request, given, sha, known, onRun) =>
        Effect.gen(function* () {
          const journal = yield* Journal
          const env = yield* GateEnv
          const facts = yield* journal.facts

          // The deploy job is the config's at the base the gate merged onto.
          const config =
            facts.base === undefined
              ? defaultRepoConfig
              : yield* readRepoConfig(env.mirror(request.repo), facts.base).pipe(
                  Effect.catch(error =>
                    journal
                      .log(`unreadable config at ${facts.base} (${error.message}): using defaults`)
                      .pipe(Effect.as(defaultRepoConfig))
                  )
                )

          return yield* watchDeploy(request.repo, sha, config, known, onRun)
        }).pipe(Effect.provideService(Journal, given), Effect.provideContext(context)),
      title: request =>
        GitHub.use(github => github.pullRequest(request.repo, request.pr)).pipe(
          Effect.map(pull => Option.some(pull.title)),
          Effect.orElseSucceed(() => Option.none<string>()),
          Effect.provideContext(context)
        ),
      parity: (request, journal, dry, tmRun) =>
        parity(request, dry, tmRun).pipe(
          Effect.provideService(Journal, journal),
          Effect.provideContext(context)
        )
    }

    return operations
  })
)
