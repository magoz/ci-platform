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

/**
 * The operator's services `ci runner logs` reads (`ci-runner/units/operator`). The mirror's start
 * and finish lines stay out of the journal (its unit's `LogLevelMax`): they never fill the 100.
 */
export const runnerLogUnits = [
  'box-listener',
  'ci-runner-mint',
  'ci-runner-mirror',
  'ci-runner-tools'
] as const

export const runnerLogsArgs: ReadonlyArray<string> = [
  '--user',
  ...runnerLogUnits.flatMap(unit => ['-u', unit]),
  '-n',
  '100',
  '--no-pager'
]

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
    Command.make('logs', {}, () => invoke('journalctl', runnerLogsArgs)),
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
