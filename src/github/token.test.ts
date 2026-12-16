import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, vi } from 'vitest'
import { Effect, Layer, Option, Redacted } from 'effect'
import { GitHubTokenUnavailable } from './errors.ts'
import { GitHubToken, GitHubTokenLive, parseToken } from './token.ts'

describe('parseToken', () => {
  it('takes one non-empty word, trimmed, and nothing else', () => {
    expect(Option.map(parseToken('gho_abc\n'), Redacted.value)).toEqual(Option.some('gho_abc'))
    expect(parseToken('')).toEqual(Option.none())
    expect(parseToken('two words\n')).toEqual(Option.none())
  })
})

// A fake `gh` first on PATH: `auth token` prints the token its file holds, so a test can change it.
const folder = mkdtempSync(join(tmpdir(), 'merge-queue-token-'))

afterAll(() => rmSync(folder, { recursive: true, force: true }))

const tokenFile = join(folder, 'token')

writeFileSync(
  join(folder, 'gh'),
  [
    '#!/bin/sh',
    '[ "$1 $2" = "auth token" ] || exit 2',
    `echo run >> "${tokenFile}.runs"`,
    'sleep 0.2',
    `[ -s "${tokenFile}" ] || exit 1`,
    `cat "${tokenFile}"`,
    ''
  ].join('\n')
)

chmodSync(join(folder, 'gh'), 0o755)

const live = GitHubTokenLive.pipe(Layer.provide(BunServices.layer))

describe('GitHubTokenLive', () => {
  it.live("reads gh's token once, keeps it, and reads it again on refresh", () =>
    Effect.gen(function* () {
      vi.stubEnv('PATH', `${folder}:${process.env.PATH ?? ''}`)
      writeFileSync(tokenFile, 'first-token\n')

      const token = yield* GitHubToken

      expect(Redacted.value(yield* token.current)).toBe('first-token')

      writeFileSync(tokenFile, 'second-token\n')

      expect(Redacted.value(yield* token.current)).toBe('first-token')
      expect(Redacted.value(yield* token.refresh)).toBe('second-token')
      expect(Redacted.value(yield* token.current)).toBe('second-token')
    }).pipe(Effect.provide(live))
  )

  it.live('runs gh once for refreshes asked together', () =>
    Effect.gen(function* () {
      vi.stubEnv('PATH', `${folder}:${process.env.PATH ?? ''}`)
      writeFileSync(tokenFile, 'shared-token\n')
      writeFileSync(`${tokenFile}.runs`, '')

      const token = yield* GitHubToken

      const tokens = yield* Effect.all([token.refresh, token.refresh, token.refresh], {
        concurrency: 'unbounded'
      })

      expect(tokens.map(Redacted.value)).toEqual(['shared-token', 'shared-token', 'shared-token'])
      expect(readFileSync(`${tokenFile}.runs`, 'utf8')).toBe('run\n')
    }).pipe(Effect.provide(live))
  )

  it.live('fails typed when gh is logged out, and says nothing of a token', () =>
    Effect.gen(function* () {
      vi.stubEnv('PATH', `${folder}:${process.env.PATH ?? ''}`)
      writeFileSync(tokenFile, '')

      const token = yield* GitHubToken
      const failure = yield* Effect.flip(token.current)

      expect(failure).toBeInstanceOf(GitHubTokenUnavailable)
      expect(failure).toMatchObject({ message: 'gh auth token exited 1: logged out?' })
    }).pipe(Effect.provide(live))
  )
})
