import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { fixFiles, renderFixOutcome } from './command.ts'
import { StringWidthLintLive } from './live.ts'

// `bun run string-width --fix <file>...`: the script's only runtime boundary.

const stringWidth = Command.make(
  'string-width',
  {
    fix: Flag.Boolean('fix').pipe(
      Flag.withDescription("Split each long string the rule can, into parts joined with ' '")
    ),
    files: Argument.String('files').pipe(Argument.variadic({ min: 1 }))
  },
  ({ fix, files }) =>
    fix
      ? fixFiles(files).pipe(
          Effect.flatMap(outcome => Console.log(renderFixOutcome(outcome))),
          Effect.provide(StringWidthLintLive)
        )
      : Console.log('Nothing to do without --fix (AGENTS.md STRING WIDTH).')
).pipe(
  Command.withDescription(
    [
      'The fixer for local/max-string-width: splits each long string it can into parts joined',
      "with ' '"
    ].join(' ')
  )
)

Command.run(stringWidth, { version: '0' }).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
