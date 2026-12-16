import { fileURLToPath } from 'node:url'
import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'
import { renderDocsProblems } from './check.ts'
import { checkDocs } from './live.ts'

// `bun run docs:check`: the script's only runtime boundary. A problem sets the exit code.

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/u, '')

const program = checkDocs(root).pipe(
  Effect.flatMap(({ checked, problems }) =>
    Console.log(renderDocsProblems(checked, problems)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (problems.length > 0) process.exitCode = 1
        })
      )
    )
  ),
  Effect.catchTag('DocsCheckError', error =>
    Console.error(`docs:check: ${error.message}`).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = 1
        })
      )
    )
  )
)

program.pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
