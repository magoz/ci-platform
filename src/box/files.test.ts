import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Effect, Option } from 'effect'
import { makeBoxFiles, parsePressure, parseSwap } from './files.ts'

// Moved from Panel (`src/lib/services/ci-files/live-layer.test.ts`), with the host's pressure.

const base = mkdtempSync(join(tmpdir(), 'merge-queue-box-files-'))

const paths = {
  runnerDir: join(base, 'opt'),
  listenerRuntimeDir: join(base, 'listener'),
  tmStatusDir: join(base, 'tm'),
  proc: join(base, 'proc')
}

afterAll(() => rmSync(base, { recursive: true, force: true }))

const files = makeBoxFiles(paths).pipe(Effect.provide(BunServices.layer))

describe('BoxFiles', () => {
  it("reads the host's pressure and swap", () => {
    expect(
      parsePressure(
        [
          'some avg10=11.20 avg60=6.56 avg300=5.35 total=1\nfull avg10=1.00 avg60=0.50',
          'avg300=0.10 total=2\n'
        ].join(' ')
      )
    ).toEqual({ avg10: 11.2, avg60: 6.56, avg300: 5.35 })
    expect(parseSwap('SwapTotal:       4096 kB\nSwapFree:        1024 kB\n')).toEqual({
      used: 3_145_728,
      total: 4_194_304
    })
    expect(parseSwap('SwapTotal:       0 kB\nSwapFree:        0 kB\n')).toBeUndefined()
  })

  it.live('answers nothing where no runner is installed, no queue without its folder', () =>
    Effect.gen(function* () {
      const box = yield* files

      expect(yield* box.config).toEqual(Option.none())
      expect(yield* box.listener).toEqual(Option.none())
      expect(yield* box.gateStatuses).toEqual(Option.none())
      expect(yield* box.command(123)).toEqual(Option.none())
      expect(yield* box.host).toEqual({ cpu: undefined, memory: undefined, swap: undefined })
    })
  )

  it.live("reads config.env, the listener's queue, tm.sh's files, a command and pressure", () =>
    Effect.gen(function* () {
      mkdirSync(paths.runnerDir, { recursive: true })
      mkdirSync(paths.listenerRuntimeDir, { recursive: true })
      mkdirSync(paths.tmStatusDir, { recursive: true })
      mkdirSync(join(paths.proc, '42'), { recursive: true })
      mkdirSync(join(paths.proc, 'pressure'), { recursive: true })
      writeFileSync(join(paths.runnerDir, 'config.env'), 'CI_SLOTS=16\n')
      writeFileSync(join(paths.listenerRuntimeDir, 'queue.json'), '{"version":2}')
      writeFileSync(join(paths.tmStatusDir, 'pr-820.json'), '{"pr":820}')
      // A status file on its way in, and anything else there, are not read.
      writeFileSync(join(paths.tmStatusDir, '.pr-821.json.77'), '{"pr":821}')
      writeFileSync(join(paths.tmStatusDir, 'notes.txt'), 'x')
      writeFileSync(join(paths.proc, '42', 'cmdline'), ['bash', './tm.sh', '820', ''].join('\0'))
      writeFileSync(
        join(paths.proc, 'pressure', 'cpu'),
        'some avg10=1.00 avg60=2.00 avg300=3.00 total=9\n'
      )

      const box = yield* files

      expect(yield* box.config).toEqual(Option.some('CI_SLOTS=16\n'))
      expect(yield* box.listener).toEqual(Option.some('{"version":2}'))
      expect(yield* box.gateStatuses).toEqual(Option.some(['{"pr":820}']))

      // tm.sh retired: the folder is not read, its files there or not.
      const retired = yield* makeBoxFiles({ ...paths, tmStatusDir: null }).pipe(
        Effect.provide(BunServices.layer)
      )

      expect(yield* retired.gateStatuses).toEqual(Option.none())
      expect(yield* box.command(42)).toEqual(Option.some('bash ./tm.sh 820'))
      expect(yield* box.command(-1)).toEqual(Option.none())
      expect((yield* box.host).cpu).toEqual({ avg10: 1, avg60: 2, avg300: 3 })
    })
  )
})
