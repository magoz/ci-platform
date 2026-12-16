import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Effect, Redacted } from 'effect'
import { ensureToken, isToken } from './token.ts'

const root = mkdtempSync(join(tmpdir(), 'merge-queue-token-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

const ensure = (file: string) => ensureToken(file).pipe(Effect.provide(BunServices.layer))

describe('ensureToken', () => {
  it.live('makes a random token, 0600, once, and reads the same one after', () =>
    Effect.gen(function* () {
      const file = join(root, 'made', 'token')
      const first = yield* ensure(file)
      const again = yield* ensure(file)

      expect(Redacted.value(first)).toMatch(/^[0-9a-f]{64}$/u)
      expect(Redacted.value(again)).toBe(Redacted.value(first))
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(file, 'utf8').trim()).toBe(Redacted.value(first))
      expect(String(first)).not.toContain(Redacted.value(first))
    })
  )

  it.live('refuses a file others may read, or one that holds no token', () =>
    Effect.gen(function* () {
      const open = join(root, 'open')
      const junk = join(root, 'junk')

      writeFileSync(open, `${'a'.repeat(64)}\n`, { mode: 0o644 })
      chmodSync(open, 0o644)
      writeFileSync(junk, 'secret\n', { mode: 0o600 })

      expect((yield* ensure(open).pipe(Effect.flip)).message).toMatch(/others may read it/u)
      expect((yield* ensure(junk).pipe(Effect.flip)).message).toMatch(/holds no token/u)
    })
  )
})

describe('isToken', () => {
  it('is the token, and nothing else', () => {
    const token = Redacted.make('b'.repeat(64))

    expect(isToken(token, 'b'.repeat(64))).toBe(true)
    expect(isToken(token, 'b'.repeat(63))).toBe(false)
    expect(isToken(token, '')).toBe(false)
  })
})
