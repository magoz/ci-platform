import { Duration, Effect, FileSystem, Random, Ref, Schedule, Schema, Stream } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { command, commandOutput } from '../../src/process/command-output.ts'
import { Health } from '../../src/api/health.ts'
import { Status } from '../../src/api/status.ts'

export class BunSmokeError extends Schema.TaggedError<BunSmokeError>()('BunSmokeError', {
  message: Schema.String
}) {}

const failed = (message: string) => () => new BunSmokeError({ message })

/**
 * How `merge-queue` is run: a program and the arguments before the command's own
 * (`bun src/main.ts`).
 */
export type MergeQueueInvocation = {
  readonly program: string
  readonly args: ReadonlyArray<string>
}

// High ports below Linux's ephemeral range (32768-60999: a busy box's outgoing connections take
// those, and a server's port among them was taken now and then), clear of the service's 8321.
const portRange = { from: 20_000, to: 32_000 }

const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(Status))

/**
 * `merge-queue` under Bun, as the service runs: `--version` prints `version`, and `serve` on a
 * random high port answers `GET /api/health` with that version and a nonce made for this run, so no
 * other process and no stale build can pass for it. The server failing before it answers (a port in
 * use, a crash) fails the smoke at once instead of waiting out the polls.
 */
export const bunSmoke = (mergeQueue: MergeQueueInvocation, version: string) =>
  Effect.gen(function* () {
    const printed = yield* commandOutput(
      command('.', mergeQueue.program, [...mergeQueue.args, '--version'])
    ).pipe(Effect.mapError(failed(`${mergeQueue.program} could not run`)))

    if (printed.exitCode !== 0 || !printed.stdout.includes(version)) {
      return yield* new BunSmokeError({
        message: `--version printed '${printed.stdout.trim()}', not ${version}`
      })
    }

    const port = yield* Random.nextIntBetween(portRange.from, portRange.to)
    const nonce = `smoke-${yield* Random.nextIntBetween(1, 1_000_000_000)}`
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const client = yield* HttpClient.HttpClient
    const fs = yield* FileSystem.FileSystem

    // A folder of the smoke's own for the service's state, config and token, never the box's: the
    // minter's and tm.sh's folders named there do not exist, so the status reads no box files and
    // asks GitHub nothing.
    const home = yield* fs
      .makeTempDirectoryScoped({ prefix: 'merge-queue-smoke-' })
      .pipe(Effect.mapError(failed('no temporary folder')))

    yield* fs
      .writeFileString(
        `${home}/config.json`,
        JSON.stringify({
          port,
          minterDir: `${home}/none`,
          minterRuntimeDir: `${home}/none`,
          tmStatusDir: `${home}/none`
        })
      )
      .pipe(Effect.mapError(failed('no config file')))

    // The server runs until this scope closes, which kills it.
    const server = yield* spawner
      .spawn(
        ChildProcess.make(mergeQueue.program, [
          ...mergeQueue.args,
          'serve',
          '--port',
          String(port),
          '--nonce',
          nonce,
          '--state-dir',
          `${home}/state`,
          '--config',
          `${home}/config.json`
        ])
      )
      .pipe(Effect.mapError(failed('merge-queue serve could not start')))

    // What the server last said, for a failure to name.
    const said = yield* Ref.make('')

    yield* Effect.forkScoped(
      server.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        // Bun's own footer (`Bun v1.4.2 (Linux x64)`) after a crash says nothing of the crash.
        Stream.runForEach(line =>
          line.trim() === '' || /^Bun v\d/u.test(line.trim())
            ? Effect.void
            : Ref.set(said, line.trim())
        )
      )
    )

    const healthy = client
      .get(`http://127.0.0.1:${port}/api/health`)
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Health)),
        Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 50 }),
        Effect.mapError(failed(`GET /api/health on port ${port} did not answer as expected`))
      )

    const exited = server.exitCode.pipe(
      Effect.mapError(failed('merge-queue serve could not be watched')),
      Effect.flatMap(code =>
        Ref.get(said).pipe(
          Effect.flatMap(last => {
            const said = last === '' ? '' : `: ${last}`

            return Effect.fail(
              new BunSmokeError({
                message: `merge-queue serve exited (${code}) before it answered${said}`
              })
            )
          })
        )
      )
    )

    const health = yield* Effect.raceFirst(healthy, exited)

    if (health.version !== version || health.nonce !== nonce) {
      return yield* new BunSmokeError({
        message: [
          `GET /api/health answered ${health.version} with nonce ${health.nonce ?? 'none'}, not`,
          `${version} with ${nonce}`
        ].join(' ')
      })
    }

    // The service's state as the CLI reads it (`merge-queue status --json`, finding the service by
    // the smoke's config): its queues restored from an empty state folder.
    const statusOut = yield* commandOutput(
      ChildProcess.make(mergeQueue.program, [...mergeQueue.args, 'status', '--json'], {
        env: { MERGE_QUEUE_CONFIG: `${home}/config.json` },
        extendEnv: true
      })
    ).pipe(Effect.mapError(failed('merge-queue status could not run')))

    const status = yield* decodeStatus(statusOut.stdout).pipe(
      Effect.mapError(
        failed(
          [
            `merge-queue status --json exited ${statusOut.exitCode} with no status:`,
            `${statusOut.stdout.trim()} ${statusOut.stderr.trim()}`.slice(0, 400)
          ].join(' ')
        )
      )
    )

    if (status.version !== version) {
      return yield* new BunSmokeError({
        message: `merge-queue status answered ${status.version}, not ${version}`
      })
    }

    return [
      `bun smoke: merge-queue --version, GET /api/health and merge-queue status on port ${port}`,
      `answer ${version} and this run's nonce (${status.queues.length} queues)`
    ].join(' ')
  }).pipe(Effect.scoped)
