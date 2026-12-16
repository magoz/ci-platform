import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Clock, Console, Effect, FileSystem, Layer, Option, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { command, commandOutput } from '../process/command-output.ts'
import { Job, Result, RunId, RunnerError } from '../protocol/run.ts'
import { dockerLayer } from '../runner/docker.ts'
import { slotLayer } from '../runner/slot.ts'
import { serveRunner } from '../runner/service.ts'
import { spoolLayer, Store } from '../store/store.ts'

const root = join(
  process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? '/nonexistent', '.local/state'),
  'ci/runner'
)

const spool = spoolLayer(root)

const image = process.env.CI_RUNNER_IMAGE ?? 'node:24-trixie-slim'

export const runServer = serveRunner(root).pipe(
  Effect.provide(Layer.mergeAll(spool, dockerLayer(root, image), slotLayer(root)))
)

const readId = (id: string) =>
  Schema.decodeUnknownEffect(RunId)(id).pipe(Effect.mapError(() => fail('Invalid private run id')))

const fail = (message: string) => new RunnerError({ message })

const localGit = (args: ReadonlyArray<string>) =>
  commandOutput(command('.', 'git', ['--no-replace-objects', ...args])).pipe(
    Effect.flatMap(output =>
      output.exitCode === 0
        ? Effect.succeed(output.stdout.trim())
        : Effect.fail(fail('Cannot read the requested local git revision'))
    )
  )

const submit = (ref: string, script: string, box: boolean) =>
  Effect.gen(function* () {
    const store = yield* Store
    const fs = yield* FileSystem.FileSystem
    const sha = yield* localGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])

    if (box) {
      const config = yield* fs.readFileString(
        join(process.env.CI_RUNNER_DIR ?? '/opt/ci-runner', 'config.env')
      )

      const authors = /^CI_TRUSTED_AUTHORS='([^']+)'$/mu.exec(config)?.[1]?.split(/\s+/u) ?? []
      const author = yield* localGit(['show', '-s', '--format=%ae', sha])

      if (!authors.includes(author))
        return yield* fail('Snapshot author is not trusted on this host')
    }

    const id = `run-${yield* Clock.currentTimeMillis}-${randomUUID().replaceAll('-', '')}`

    // Worktrees of this clone share a cache; neither the path nor a remote goes to a slot.
    const target = box
      ? {
          box: createHash('sha256')
            .update(yield* localGit(['rev-parse', '--path-format=absolute', '--git-common-dir']))
            .digest('hex')
            .slice(0, 32)
        }
      : {}

    const job = yield* Schema.decodeUnknownEffect(Job)({ id, sha, script, ...target }).pipe(
      Effect.mapError(() => fail('Invalid snapshot or command (expected 1–4096 characters)'))
    )

    const path = join(root, `${job.id}.tar`)

    yield* localGit(['archive', '--format=tar', `--output=${path}`, job.sha])
    yield* fs.chmod(path, 0o444)
    yield* store.write(`pending/${job.id}`, Job, job)
    yield* Console.log(`${job.id} ${sha}`)

    return job.id
  })

const logs = (id: RunId) =>
  Store.use(store => store.read(`logs/${id}`, Schema.String)).pipe(
    Effect.flatMap(text => Console.log(Option.getOrElse(text, () => 'No completed log')))
  )

const decodeLocks = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      locks: Schema.Array(
        Schema.Struct({ type: Schema.String, path: Schema.NullOr(Schema.String) })
      )
    })
  )
)

export const runnerLocked = (output: string, directory: string) =>
  Option.exists(decodeLocks(output), ({ locks }) =>
    locks.some(lock => lock.type === 'FLOCK' && lock.path === join(directory, 'serve.lock'))
  )

// Raw lslocks escapes spaces. JSON preserves the kernel lock's actual path.
const runnerAvailable = commandOutput(command('.', 'lslocks', ['-Jnu', '-o', 'TYPE,PATH'])).pipe(
  Effect.flatMap(output =>
    output.exitCode === 0 && runnerLocked(output.stdout, root)
      ? Effect.void
      : Effect.fail(
          fail('Private runner offline. Start ci serve --runner or submit with --detach.')
        )
  )
)

const follow = (id: RunId) =>
  Effect.gen(function* () {
    const store = yield* Store

    let checks = 0

    for (;;) {
      const result = yield* store.read(`results/${id}`, Result)

      if (Option.isSome(result)) {
        yield* logs(id)
        const value = result.value

        if (value.state === 'failed') return yield* fail(value.message)

        if (value.state === 'cancelled') return yield* fail('Cancelled')

        if (value.code !== 0) return yield* fail(`Job exited ${value.code}`)

        return
      }

      if (++checks % 20 === 0) yield* runnerAvailable

      yield* Effect.sleep('500 millis')
    }
  })

const run = Command.make(
  'run',
  {
    ref: Flag.String('ref').pipe(Flag.withDefault('HEAD')),
    box: Flag.Boolean('box').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Use a private Box slot with internet access and rootless Docker')
    ),
    script: Flag.String('command'),
    detach: Flag.Boolean('detach').pipe(Flag.withDefault(false))
  },
  ({ ref, script, detach, box }) =>
    (detach ? Effect.void : runnerAvailable).pipe(
      Effect.andThen(submit(ref, script, box)),
      Effect.flatMap(id => (detach ? Effect.void : follow(id))),
      Effect.provide(spool)
    )
).pipe(Command.withDescription('Submit a local git snapshot to the private runner'))

const runs = Command.make('runs', {}, () =>
  Effect.gen(function* () {
    const store = yield* Store
    const pending = yield* store.list('pending')
    const done = yield* store.list('results')

    for (const key of pending) {
      const id = key.slice('pending/'.length)
      const started = yield* store.read(`started/${id}`, Schema.Boolean)

      yield* Console.log(`${id} ${Option.isSome(started) ? 'running' : 'queued'}`)
    }

    for (const key of done.toReversed().slice(0, 30)) {
      const result = yield* store.read(key, Result)

      if (Option.isSome(result)) {
        yield* Console.log(`${key.slice('results/'.length)} ${JSON.stringify(result.value)}`)
      }
    }
  }).pipe(Effect.provide(spool))
).pipe(Command.withDescription('Private jobs and recent results'))

const log = Command.make('logs', { id: Argument.String('id') }, ({ id }) =>
  readId(id).pipe(Effect.flatMap(logs), Effect.provide(spool))
).pipe(Command.withDescription('Read a completed job log'))

export const cancelRun = (name: string) =>
  Effect.gen(function* () {
    const id = yield* readId(name)
    const store = yield* Store
    const job = yield* store.read(`pending/${id}`, Job)

    if (Option.isNone(job)) return yield* fail(`No pending job ${id}`)

    yield* store.write(`cancel/${id}`, Schema.Boolean, true)
    yield* Console.log(`Cancellation requested: ${id}`)
  }).pipe(Effect.provide(spool))

const doctor = Command.make('doctor', {}, () =>
  Effect.gen(function* () {
    for (const [program, ...args] of [
      ['git', '--version'],
      ['id', '-u', 'ci'],
      ['docker', 'image', 'inspect', image]
    ]) {
      if (program === undefined) continue

      const check = yield* commandOutput(command('.', program, args))

      if (check.exitCode !== 0) return yield* fail(`${program} check failed`)
      yield* Console.log(`${program}: OK`)
    }

    yield* Console.log(`Runner: ${root}, ${image}`)
  })
).pipe(Command.withDescription('Check private runner prerequisites'))

export const runnerCommands = [run, runs, log, doctor] as const
