import { fileURLToPath } from 'node:url'
import { BunHttpClient, BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect, Layer } from 'effect'
import { resolveVersion } from '../../src/version.ts'
import { bunSmoke } from './smoke.ts'

// `bun run test:bun`: the script's only runtime boundary. A failure sets the exit code.
// `merge-queue` runs from source, as it does on box (no build is shipped).

const main = fileURLToPath(new URL('../../src/main.ts', import.meta.url))

const program = resolveVersion.pipe(
  Effect.flatMap(version => bunSmoke({ program: process.execPath, args: [main] }, version)),
  Effect.flatMap(Console.log),
  Effect.catchTag('BunSmokeError', error =>
    Console.error(`bun smoke: ${error.message}`).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = 1
        })
      )
    )
  )
)

program.pipe(
  Effect.provide(Layer.mergeAll(BunServices.layer, BunHttpClient.layer)),
  BunRuntime.runMain
)
