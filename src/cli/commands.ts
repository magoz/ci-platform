import { Console, Effect, Layer, Option } from 'effect'
import { Command, Flag } from 'effect/cli'
import { about } from '../about.ts'
import { serveLayer } from '../server/serve.ts'
import { clientCommands } from './client-commands.ts'
import { loadServiceConfig } from '../service/config.ts'
import { runnerCommands, runServer } from './runner.ts'
import { repo as repoCommand, runner as runnerCommand } from './host.ts'
import { ensureToken } from '../service/token.ts'

/** A TCP port, checked where the CLI reads it. */
export const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65_535

export const servicesFor = (options: {
  readonly runner: boolean
  readonly queue: boolean
  readonly file: Option.Option<string>
  readonly stateDir: Option.Option<string>
}) => {
  if (options.runner) return options.queue ? 'both' : 'runner'

  return options.queue || Option.isSome(options.file) || Option.isSome(options.stateDir)
    ? 'queue'
    : 'auto'
}

/** Legacy deployments default to queue only. Explicit flags select either or both services. */
export const serveCommand = (version: string) =>
  Command.make(
    'serve',
    {
      runner: Flag.Boolean('runner').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Serve the private runner only')
      ),
      queue: Flag.Boolean('queue').pipe(
        Flag.withDefault(false),
        Flag.withDescription('Serve the merge queue only')
      ),
      port: Flag.Int('port').pipe(
        Flag.withDescription('The loopback port to listen on (default: the config, else 8321)'),
        Flag.filter(isPort, port => `--port ${port} is not a port (1-65535)`),
        Flag.optional
      ),
      stateDir: Flag.String('state-dir').pipe(
        Flag.withDescription(
          'Queue state folder (default: the config, else ~/.local/state/ci/queue)'
        ),
        Flag.optional
      ),
      config: Flag.String('config').pipe(
        Flag.withDescription('Queue config (legacy path or ~/.config/ci/config.json)'),
        Flag.optional
      ),
      nonce: Flag.String('nonce').pipe(
        Flag.withDescription(
          'A value GET /api/health echoes, so a client knows it reached this process'
        ),
        Flag.optional
      )
    },
    ({ port, stateDir, config: file, nonce, runner, queue }) =>
      Effect.gen(function* () {
        const services = servicesFor({ runner, queue, file, stateDir })

        if (services === 'runner') return yield* runServer

        const config = yield* loadServiceConfig(process.env, file, process.getuid?.() ?? 0)

        const settled = {
          ...config,
          port: Option.getOrElse(port, () => config.port),
          stateDir: Option.getOrElse(stateDir, () => config.stateDir)
        }

        // The token every POST must carry, made on the first start (never printed).
        const token = yield* ensureToken(settled.tokenFile)

        const server = Layer.launch(
          serveLayer(
            { hostname: '127.0.0.1', port: settled.port },
            { version, nonce: Option.getOrUndefined(nonce) },
            settled,
            token
          )
        )

        if (services === 'queue' || (services === 'auto' && config.legacy)) {
          return yield* server
        }

        yield* Console.log('Starting queue and private runner')

        yield* runServer.pipe(
          Effect.catch(error => Effect.logError(`Private runner unavailable: ${error.message}`)),
          Effect.forkChild
        )

        return yield* server
      })
  ).pipe(
    Command.withDescription(
      'Run the queue and private runner, or choose one with --queue or --runner'
    )
  )

/** One command tree, including the original merge-queue commands. */
export const ciCommand = (version: string) =>
  Command.make('ci').pipe(
    Command.withDescription(about),
    Command.withSubcommands([
      serveCommand(version),
      ...clientCommands,
      ...runnerCommands,
      runnerCommand,
      repoCommand
    ])
  )

export const runCi = (version: string) =>
  Command.run(ciCommand(version), { version }).pipe(Effect.asVoid)
