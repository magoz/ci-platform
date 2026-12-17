#!/usr/bin/env bun
import { BunHttpClient, BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect, Layer } from 'effect'
import { CliError } from 'effect/cli'
import { runCi } from './cli/commands.ts'
import { resolveVersion } from './version.ts'

// The process entry: the program runs once, here, at the outermost boundary, which alone picks the
// platform and the HTTP transport, and sets the exit code: 1 a failed job or merge (or a
// parity that differs), 2 a request the service refused or could not take, a command line that
// is not one, a config it cannot read, or a state folder another serve holds.
const exit = (code: number) =>
  Effect.sync(() => {
    process.exitCode = code
  })

resolveVersion.pipe(
  Effect.flatMap(runCi),
  Effect.catchTags({
    StoreError: error => Console.error(`ci: ${error.message}`).pipe(Effect.andThen(exit(2))),
    PlatformError: error => Console.error(`ci: ${error.message}`).pipe(Effect.andThen(exit(2))),
    RunnerError: error => Console.error(`ci: ${error.message}`).pipe(Effect.andThen(exit(1))),
    ExitCode: ({ code }) => exit(code),
    ServiceRefused: error =>
      Console.error(`merge-queue: ${error.message}`).pipe(Effect.andThen(exit(2))),
    ServiceUnreachable: error =>
      Console.error(`merge-queue: ${error.message}`).pipe(Effect.andThen(exit(2))),
    ServiceVersionMismatch: error =>
      Console.error(`merge-queue: ${error.message}`).pipe(Effect.andThen(exit(2))),
    ServiceConfigInvalid: error =>
      Console.error(`merge-queue: ${error.file}: ${error.message}`).pipe(Effect.andThen(exit(2))),
    // Another serve holds the state folder: starting again changes nothing (a unit's
    // RestartPreventExitStatus=2 stops there).
    StateLocked: error =>
      Console.error(`merge-queue: ${error.message}`).pipe(Effect.andThen(exit(2)))
  }),
  // The command line itself was wrong (its help is printed): a bad request.
  Effect.catchIf(CliError.isCliError, error =>
    error instanceof CliError.ShowHelp && error.errors.length === 0 ? Effect.void : exit(2)
  ),
  Effect.provide(Layer.mergeAll(BunServices.layer, BunHttpClient.layer)),
  BunRuntime.runMain
)
