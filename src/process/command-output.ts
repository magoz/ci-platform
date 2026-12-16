import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** A finished command: its exit code and its whole stdout and stderr, as text. */
export type CommandOutput = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Runs `command` to its end and returns its exit code with its whole stdout and stderr, read while
 * it runs: a child that writes more than a pipe holds (64 KiB on Linux) blocks until someone reads
 * it, so waiting for its exit before reading would never end (web's `git ls-files` hung one e2e run
 * in six that way). Every child process `merge-queue` runs goes through here (AGENTS.md, CODE
 * STYLE).
 */
export const commandOutput = (command: ChildProcess.Command) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return yield* spawner.spawn(command).pipe(
      Effect.flatMap(child =>
        Effect.all(
          {
            exitCode: child.exitCode,
            stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
            stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString)
          },
          { concurrency: 'unbounded' }
        )
      ),
      Effect.map(({ exitCode, stdout, stderr }) => ({
        exitCode: Number(exitCode),
        stdout,
        stderr
      })),
      Effect.scoped
    )
  })

/** `ChildProcess.make` for a command and its arguments, run in `cwd`. */
export const command = (cwd: string, name: string, args: ReadonlyArray<string>) =>
  ChildProcess.make(name, [...args], { cwd })
