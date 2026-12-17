import { join } from 'node:path'
import { Console, Effect } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { command, commandOutput } from '../process/command-output.ts'
import { RunnerError } from '../protocol/run.ts'

const host =
  process.env.CI_RUNNER_HOST ?? join(process.env.HOME ?? '/nonexistent', '.config/ci/runner')

const invoke = (program: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const output = yield* commandOutput(command(host, program, args))

    if (output.stdout) yield* Console.log(output.stdout.trimEnd())

    if (output.exitCode !== 0) {
      return yield* new RunnerError({
        message: output.stderr.trim() || `Runner command failed (${output.exitCode})`
      })
    }

    if (output.stderr) yield* Console.error(output.stderr.trimEnd())
  })

const action = (name: string, mode: string) =>
  Command.make(name, {}, () => invoke('./install.sh', [mode]))

export const runner = Command.make('runner').pipe(
  Command.withDescription('Manage the installed slot runtime'),
  Command.withSubcommands([
    action('status', 'status'),
    action('doctor', 'check'),
    action('drain', 'drain'),
    action('resume', 'resume'),
    action('upgrade', 'apply').pipe(Command.withDescription('Apply the reviewed host release pin')),
    Command.make('logs', {}, () =>
      invoke('journalctl', [
        '--user',
        '-u',
        'box-listener',
        '-u',
        'ci-runner-mint',
        '-u',
        'ci-runner-mirror',
        '-u',
        'ci-runner-tools',
        '-n',
        '100',
        '--no-pager'
      ])
    ),
    Command.make('history', {}, () => invoke('./runtime', ['history'])),
    Command.make('rollback', {}, () => invoke('./runtime', ['rollback']))
  ])
)

export const repo = Command.make('repo').pipe(
  Command.withSubcommands([
    Command.make(
      'add',
      {
        repository: Argument.String('owner/repo'),
        dry: Flag.Boolean('dry').pipe(Flag.withDefault(false))
      },
      ({ repository, dry }) => invoke('./runtime', ['add', repository, ...(dry ? ['--dry'] : [])])
    ).pipe(Command.withDescription('Validate exclusive access and stage a host config edit'))
  ])
)
