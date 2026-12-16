import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Effect, Option } from 'effect'
import {
  answerKey,
  backoffEnd,
  lastPoll,
  makeBoxFiles,
  parsePressure,
  parseSwap,
  steadyEtag
} from './files.ts'

// Moved from Panel (`src/lib/services/ci-files/live-layer.test.ts`), with the host's pressure.

const base = mkdtempSync(join(tmpdir(), 'merge-queue-box-files-'))

const paths = {
  minterDir: join(base, 'opt'),
  minterRuntimeDir: join(base, 'run'),
  listenerRuntimeDir: join(base, 'listener'),
  tmStatusDir: join(base, 'tm'),
  proc: join(base, 'proc')
}

afterAll(() => rmSync(base, { recursive: true, force: true }))

const files = makeBoxFiles(paths).pipe(Effect.provide(BunServices.layer))

const listPath = 'repos/acme/web/actions/runs?status=queued&per_page=100&exclude_pull_requests=true'

describe('BoxFiles', () => {
  it("keys an answer as the minter does (sha256sum's first 32 hex digits)", () => {
    const shell = execFileSync('sh', [
      '-c',
      'printf "%s" "$1" | sha256sum | cut -c1-32',
      '-',
      listPath
    ])

    expect(answerKey(listPath)).toBe(shell.toString().trim())
  })

  it("finds the minter's last poll in its call log, and its backoff's end", () => {
    expect(lastPoll('1796724500 poll poll\n1796724501 304 runs-list\n1796724502 200 jobs\n')).toBe(
      1_796_724_500_000
    )
    expect(lastPoll('1796724501 304 runs-list\n')).toBeUndefined()
    expect(backoffEnd('1796724600 120\n')).toBe(1_796_724_600_000)
    expect(backoffEnd('nonsense')).toBeUndefined()
  })

  it('seeds a kept body only with an ETag that did not change while the body was read', () => {
    expect(steadyEtag(Option.some('W/"a"'), Option.some('W/"a"'))).toEqual(Option.some('W/"a"'))
    expect(steadyEtag(Option.some('W/"a"'), Option.some('W/"b"'))).toEqual(Option.none())
    expect(steadyEtag(Option.none(), Option.some('W/"b"'))).toEqual(Option.none())
    expect(steadyEtag(Option.some('W/"a"'), Option.none())).toEqual(Option.none())
  })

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

  it.live('answers nothing where no minter runs, no queue without its folder', () =>
    Effect.gen(function* () {
      const box = yield* files

      expect(yield* box.minter).toEqual(Option.none())
      expect(yield* box.gateStatuses).toEqual(Option.none())
      expect(yield* box.answer(listPath)).toEqual(Option.none())
      expect(yield* box.command(123)).toEqual(Option.none())
      expect(yield* box.host).toEqual({ cpu: undefined, memory: undefined, swap: undefined })
    })
  )

  it.live("reads the minter's state, its kept answers, tm.sh's files, a command and pressure", () =>
    Effect.gen(function* () {
      const runtime = paths.minterRuntimeDir

      mkdirSync(paths.minterDir, { recursive: true })
      mkdirSync(join(runtime, 'etag'), { recursive: true })
      mkdirSync(paths.tmStatusDir, { recursive: true })
      mkdirSync(join(paths.proc, '42'), { recursive: true })
      mkdirSync(join(paths.proc, 'pressure'), { recursive: true })
      writeFileSync(join(paths.minterDir, 'config.env'), 'CI_SLOTS=16\n')
      writeFileSync(join(runtime, 'admitted.json'), '[]\n')
      writeFileSync(join(runtime, 'full-runs'), '2\n')
      writeFileSync(
        join(runtime, 'api.log'),
        `${'1796724000 304 jobs\n'.repeat(2000)}1796724500 poll poll\n1796724501 304 runs-list\n`
      )
      writeFileSync(join(runtime, 'etag', `${answerKey(listPath)}.body`), '{"x":1}')
      writeFileSync(join(runtime, 'etag', `${answerKey(listPath)}.etag`), 'W/"e1"\n')
      writeFileSync(join(runtime, 'backoff'), '1796724600 60\n')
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

      expect(yield* box.minter).toEqual(
        Option.some({
          config: 'CI_SLOTS=16\n',
          admitted: '[]\n',
          skipped: '[]',
          fullRuns: '2\n',
          polledAt: 1_796_724_500_000,
          backoffUntil: 1_796_724_600_000
        })
      )
      expect(yield* box.answer(listPath)).toEqual(Option.some({ body: { x: 1 }, etag: 'W/"e1"' }))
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
