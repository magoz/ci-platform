import { Effect, FileSystem, Layer } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { command, commandOutput } from '../process/command-output.ts'
import { RunnerError, SlotExecutor } from '../protocol/run.ts'
import type { RunId } from '../protocol/run.ts'

// Only the installed adapter can request capacity. Interrupting its scoped child closes the
// connection and ends the slot's namespace. The slot never sees a host path or credentials.
export const slotLayer = (root: string) =>
  Layer.effect(SlotExecutor)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const log = (id: RunId) => `${root}/${id}.slot-log`
      const unavailable = () => new RunnerError({ message: 'Box slot adapter unavailable' })
      const adapter = `${process.env.CI_RUNNER_DIR ?? '/opt/ci-runner'}/bin/ci-private`

      return SlotExecutor.of({
        execute: job =>
          commandOutput(command(root, adapter, [job.id, String(process.pid)])).pipe(
            Effect.provideContext(context),
            Effect.tap(output =>
              fs
                .writeFileString(log(job.id), output.stdout + output.stderr)
                .pipe(
                  Effect.catch(() => Effect.logWarning(`${job.id}: could not save Box slot log`))
                )
            ),
            Effect.mapError(unavailable),
            // Both job streams go to stdout. Only the adapter can report failure on stderr.
            Effect.flatMap(output =>
              output.exitCode === 125 && output.stderr.startsWith('private slot unavailable (')
                ? Effect.fail(unavailable())
                : Effect.succeed(output.exitCode)
            )
          ),
        logs: id => fs.readFileString(log(id)).pipe(Effect.mapError(unavailable)),
        cleanup: id => fs.remove(log(id), { force: true }).pipe(Effect.mapError(unavailable))
      })
    })
  )
