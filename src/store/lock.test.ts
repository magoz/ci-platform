import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from '@effect/vitest'
import { afterAll } from 'vitest'
import { Effect, Exit, Scope } from 'effect'
import { lockState, StateLocked } from './lock.ts'

const root = mkdtempSync(join(tmpdir(), 'merge-queue-lock-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Another process holding `file` with flock(1) until killed; resolves once it holds it. */
const holdElsewhere = (file: string) =>
  new Promise<{ readonly kill: () => Promise<void> }>((resolve, reject) => {
    const child = spawn('flock', [
      '--no-fork',
      '--nonblock',
      file,
      'sh',
      '-c',
      'echo held; exec sleep 60'
    ])

    child.once('error', reject)
    child.stdout.once('data', () =>
      resolve({
        kill: () =>
          new Promise(done => {
            child.once('exit', () => done())
            child.kill('SIGKILL')
          })
      })
    )
  })

describe('lockState', () => {
  it.live('lets one holder in at a time: a second is refused, then let in once released', () =>
    Effect.gen(function* () {
      const folder = join(root, 'held')
      const first = yield* Scope.make()

      yield* lockState(folder, 111).pipe(Scope.provide(first))
      expect(readFileSync(join(folder, 'serve.lock'), 'utf8')).toBe('111\n')

      const refused = yield* lockState(folder, 222).pipe(Effect.scoped, Effect.flip)

      expect(refused).toBeInstanceOf(StateLocked)
      expect(refused.message).toBe(`${folder} is held by another ci serve (pid 111)`)
      // The refused one left the holder's pid as it was.
      expect(readFileSync(join(folder, 'serve.lock'), 'utf8')).toBe('111\n')

      yield* Scope.close(first, Exit.void)
      yield* lockState(folder, 222).pipe(Effect.scoped)
    })
  )

  it.live('is free as soon as its holder dies, without a takeover', () =>
    Effect.gen(function* () {
      const folder = join(root, 'died')

      mkdirSync(folder, { recursive: true })

      const holder = yield* Effect.promise(() => holdElsewhere(join(folder, 'serve.lock')))
      const refused = yield* lockState(folder, 333).pipe(Effect.scoped, Effect.flip)

      expect(refused).toBeInstanceOf(StateLocked)

      yield* Effect.promise(holder.kill)
      yield* lockState(folder, 333).pipe(Effect.scoped)
    })
  )

  it.live("keeps the lock's descriptor from the processes it starts (close-on-exec)", () =>
    Effect.gen(function* () {
      const folder = join(root, 'exec')

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lockState(folder, 444)

          const lock = join(folder, 'serve.lock')

          const fds = readdirSync('/proc/self/fd').filter(fd => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`) === lock
            } catch {
              return false
            }
          })

          expect(fds).toHaveLength(1)

          const flags = /^flags:\s+(\d+)$/mu.exec(
            readFileSync(`/proc/self/fdinfo/${fds[0]}`, 'utf8')
          )

          // O_CLOEXEC (02000000, octal) set.
          expect(Number.parseInt(flags?.[1] ?? '0', 8) & 0o2000000).toBe(0o2000000)
        })
      )
    })
  )
})
