import { Effect, Layer, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { command, commandOutput } from '../process/command-output.ts'
import { Executor, RunnerError } from '../protocol/run.ts'
import type { Job } from '../protocol/run.ts'

const failed = (message: string) => new RunnerError({ message })

// No network, host workspace, daemon socket, inherited credentials or image pull. The sole
// read-only file is the requested git archive. Both scratch space and container logs are bounded.
export const containerArgs = (root: string, job: Job, uid: number, image: string) => [
  'create',
  '--pull=never',
  '--name',
  `ci-${job.id}`,
  '--network=none',
  '--user',
  `${uid}:${uid}`,
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--pids-limit=256',
  '--memory=2g',
  '--cpus=2',
  '--read-only',
  '--log-driver=local',
  '--log-opt=max-size=4m',
  '--log-opt=max-file=1',
  '--log-opt=compress=false',
  '--tmpfs',
  '/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777',
  '--mount',
  `type=bind,src=${root}/${job.id}.tar,dst=/source.tar,readonly`,
  '--env',
  'HOME=/tmp',
  '--env',
  'CI=true',
  '--entrypoint',
  '/bin/sh',
  image,
  '-ec',
  'mkdir /tmp/work && cd /tmp/work && tar xf /source.tar && exec /bin/sh -ec "$1"',
  'ci',
  job.script
]

export const dockerLayer = (root: string, image: string) =>
  Layer.effect(Executor)(
    Effect.gen(function* () {
      const invoke = (args: ReadonlyArray<string>) =>
        commandOutput(command('.', 'docker', args)).pipe(
          Effect.mapError(() => failed('Docker unavailable'))
        )

      const uid = yield* commandOutput(command('.', 'id', ['-u', 'ci'])).pipe(
        Effect.mapError(() => failed('Cannot resolve ci user')),
        Effect.flatMap(output =>
          Schema.decodeUnknownEffect(
            Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0))
          )(output.stdout.trim())
        ),
        Effect.mapError(() => failed('A non-root ci user is required'))
      )

      const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()

      const docker = (args: ReadonlyArray<string>) =>
        invoke(args).pipe(Effect.provideContext(context))

      const checked = (args: ReadonlyArray<string>) =>
        docker(args).pipe(
          Effect.flatMap(output =>
            output.exitCode === 0
              ? Effect.succeed(output.stdout.trim())
              : Effect.fail(failed(`docker ${args[0]} failed: ${output.stderr.slice(0, 300)}`))
          )
        )

      return Executor.of({
        logs: id =>
          docker(['logs', `ci-${id}`]).pipe(
            Effect.flatMap(output =>
              output.exitCode === 0
                ? Effect.succeed(output.stdout + output.stderr)
                : Effect.fail(failed('Container logs unavailable'))
            )
          ),
        execute: job =>
          Effect.gen(function* () {
            yield* checked(containerArgs(root, job, uid, image))
            yield* checked(['start', `ci-${job.id}`])
            const code = yield* checked(['wait', `ci-${job.id}`])

            return yield* Schema.decodeUnknownEffect(Schema.NumberFromString.check(Schema.isInt()))(
              code
            ).pipe(Effect.mapError(() => failed('Missing exit status')))
          }),
        cleanup: id =>
          Effect.gen(function* () {
            const name = `ci-${id}`
            const removed = yield* docker(['rm', '-f', name])

            if (removed.exitCode !== 0 && !removed.stderr.includes('No such container')) {
              return yield* failed(`Could not remove ${name}`)
            }
          })
      })
    })
  )
