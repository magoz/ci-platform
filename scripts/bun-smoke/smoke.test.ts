import { fileURLToPath } from 'node:url'
import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { bunSmoke } from './smoke.ts'

const standIn = fileURLToPath(new URL('./testing/stand-in.ts', import.meta.url))

const services = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)

/** The smoke against the stand-in in `mode`, its failure's message. */
const failure = (mode: string) =>
  bunSmoke(
    { program: 'env', args: [`MODE=${mode}`, process.execPath, standIn] },
    '9.9.9+test'
  ).pipe(
    Effect.flip,
    Effect.map(error => error.message),
    Effect.provide(services)
  )

describe('bunSmoke', () => {
  it.live(
    'fails as exited when the server exits before it answers, not as silent after its polls',
    () =>
      Effect.gen(function* () {
        // Without the race, the polls would run out and say the server never answered.
        expect(yield* failure('exit')).toBe(
          'merge-queue serve exited (3) before it answered: the state folder is locked'
        )
      }),
    10_000
  )

  it.live('fails when what answers is not this run (another nonce)', () =>
    Effect.gen(function* () {
      expect(yield* failure('stranger')).toMatch(
        /^GET \/api\/health answered 9\.9\.9\+test with nonce someone-else, not 9\.9\.9\+test with smoke-\d+$/u
      )
    })
  )

  it.live('fails on a version --version does not print', () =>
    Effect.gen(function* () {
      const message = yield* bunSmoke(
        { program: process.execPath, args: [standIn] },
        '1.0.0+other'
      ).pipe(
        Effect.flip,
        Effect.map(error => error.message),
        Effect.provide(services)
      )

      expect(message).toBe("--version printed 'merge-queue v9.9.9+test', not 1.0.0+other")
    })
  )

  it.live('passes when merge-queue answers its health with this nonce and its status', () =>
    Effect.gen(function* () {
      const said = yield* bunSmoke(
        { program: 'env', args: ['MODE=good', process.execPath, standIn] },
        '9.9.9+test'
      ).pipe(Effect.provide(services))

      expect(said).toMatch(/answer 9\.9\.9\+test and this run's nonce \(0 queues\)$/u)
    })
  )

  it.live('fails when the status does not answer', () =>
    Effect.gen(function* () {
      expect(yield* failure('nostatus')).toMatch(
        /^merge-queue status --json exited 0 with no status/u
      )
    })
  )
})
