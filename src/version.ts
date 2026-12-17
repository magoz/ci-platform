import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import packageJson from '../package.json' with { type: 'json' }
import { command, commandOutput } from './process/command-output.ts'

// The checkout `merge-queue` runs from, when it runs from source.
const checkout = fileURLToPath(new URL('..', import.meta.url))

/** The package's version (`0.1.4`), what a CLI and a service compare. */
export const packageVersion = packageJson.version

/**
 * This build's version: the package's, then the commit it is: the one a build was made from
 * (`bun run build` defines `process.env.MERGE_QUEUE_BUILD_COMMIT`), else the checkout's `HEAD` when
 * `merge-queue` runs from source (read once, at start), else `dev` when git cannot say.
 */
export const resolveVersion = Effect.suspend(() => {
  const built = process.env.MERGE_QUEUE_BUILD_COMMIT

  if (built !== undefined) return Effect.succeed(`${packageJson.version}+${built}`)

  return commandOutput(command(checkout, 'git', ['rev-parse', '--short', 'HEAD'])).pipe(
    Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : '')),
    Effect.orElseSucceed(() => ''),
    Effect.map(commit => `${packageJson.version}+${commit === '' ? 'dev' : commit}`)
  )
})
