import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Effect } from 'effect'
import { loadServiceConfig } from './config.ts'

const root = mkdtempSync(join(tmpdir(), 'merge-queue-config-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

/** The config with `text` as its file (none when undefined), under a home of its own. */
const load = (name: string, text?: string) => {
  const home = join(root, name)

  if (text !== undefined) {
    mkdirSync(join(home, '.config', 'merge-queue'), { recursive: true })
    writeFileSync(join(home, '.config', 'merge-queue', 'config.json'), text)
  }

  return loadServiceConfig({ HOME: home }).pipe(Effect.provide(BunServices.layer))
}

describe('loadServiceConfig', () => {
  it.live('keeps the existing lock and token even without a config file', () =>
    Effect.gen(function* () {
      const home = join(root, 'existing')
      const state = join(home, '.local/state/merge-queue')
      mkdirSync(state, { recursive: true })
      const config = yield* load('existing')
      expect(config.legacy).toBe(true)
      expect(config.stateDir).toBe(state)
      expect(config.tokenFile).toBe(join(home, '.config/merge-queue/token'))

      const custom = yield* loadServiceConfig({
        HOME: home,
        MERGE_QUEUE_CONFIG: join(home, 'custom/config.json')
      }).pipe(Effect.provide(BunServices.layer))

      expect(custom.stateDir).toBe(state)
      expect(custom.tokenFile).toBe(join(home, 'custom/token'))
    })
  )

  it.live('starts empty with no repository list, port 8321 and private queue state', () =>
    Effect.gen(function* () {
      const config = yield* load('none')

      expect(config.repos).toEqual([])
      expect(config.port).toBe(8321)
      expect(config.stateDir).toBe(join(root, 'none', '.local', 'state', 'ci', 'queue'))
    })
  )

  it.live("takes the file's values over the defaults", () =>
    Effect.gen(function* () {
      const config = yield* load(
        'some',
        JSON.stringify({ repos: [{ name: 'acme/web', remote: '/srv/web.git' }], port: 9000 })
      )

      expect(config.repos).toEqual([{ name: 'acme/web', remote: '/srv/web.git' }])
      expect(config.port).toBe(9000)
    })
  )

  it.live("reads tm.sh's status folder only when tmStatus turns it on (tm.sh is retired)", () =>
    Effect.gen(function* () {
      expect((yield* load('tm-default')).box.tmStatusDir).toBeNull()
      expect(
        (yield* load('tm-dir-only', JSON.stringify({ tmStatusDir: '/srv/tm' }))).box.tmStatusDir
      ).toBeNull()
      expect((yield* load('tm-on', JSON.stringify({ tmStatus: true }))).box.tmStatusDir).toBe(
        join(root, 'tm-on', '.cache', 'tm')
      )
      expect(
        (yield* load('tm-on-dir', JSON.stringify({ tmStatus: true, tmStatusDir: '/srv/tm' }))).box
          .tmStatusDir
      ).toBe('/srv/tm')
    })
  )

  it.live("reads the runner's folder, under its name before 0.1.4 too", () =>
    Effect.gen(function* () {
      expect((yield* load('runner-default')).box.runnerDir).toBe('/opt/ci-runner')
      expect((yield* load('runner', JSON.stringify({ runnerDir: '/srv/ci' }))).box.runnerDir).toBe(
        '/srv/ci'
      )

      const legacy = yield* load(
        'runner-legacy',
        JSON.stringify({ minterDir: '/srv/old', minterRuntimeDir: '/run/old' })
      )

      expect(legacy.box.runnerDir).toBe('/srv/old')
      expect(
        (yield* load(
          'runner-both',
          JSON.stringify({ runnerDir: '/srv/ci', minterDir: '/srv/old' })
        )).box.runnerDir
      ).toBe('/srv/ci')
    })
  )

  it.live('refuses an unknown key, a repository named twice, and a name not lowercase', () =>
    Effect.gen(function* () {
      const typo = yield* load('typo', JSON.stringify({ prot: 1 })).pipe(Effect.flip)

      const twice = yield* load(
        'twice',
        JSON.stringify({ repos: [{ name: 'acme/web' }, { name: 'acme/web' }] })
      ).pipe(Effect.flip)

      const upper = yield* load('upper', JSON.stringify({ repos: [{ name: 'Acme/WEB' }] })).pipe(
        Effect.flip
      )

      expect(typo.message).toMatch(/^unknown keys prot: the keys are repos, port, /u)
      expect(twice.message).toBe('a repository is named twice: name each once')
      expect(upper.message).toMatch(/lowercase owner\/name: write Acme\/WEB lowercase/u)
    })
  )

  it.live(
    'refuses a remote that could carry a credential; names the repository, never the remote',
    () =>
      Effect.gen(function* () {
        for (const remote of [
          'https://x-access-token:ghp_secret@github.com/acme/web.git',
          'ssh://me:pw@github.com/acme/web.git',
          'relative/web.git',
          '/srv/../etc/web.git'
        ]) {
          const refused = yield* load(
            `remote-${remote.length}`,
            JSON.stringify({ repos: [{ name: 'acme/web', remote }] })
          ).pipe(Effect.flip)

          expect(refused.message).toMatch(/^the remote of acme\/web is not/u)
          expect(refused.message).not.toContain('secret')
        }

        for (const remote of [
          'git@github.com:acme/web.git',
          'ssh://git@github.com:22/acme/web.git',
          '/srv/web.git'
        ]) {
          const config = yield* load(
            `ok-${remote.length}`,
            JSON.stringify({ repos: [{ name: 'acme/web', remote }] })
          )

          expect(config.repos[0]?.remote).toBe(remote)
        }
      })
  )

  it.live('keeps the token beside the config file', () =>
    Effect.gen(function* () {
      expect((yield* load('tokens')).tokenFile).toBe(join(root, 'tokens', '.config', 'ci', 'token'))
    })
  )
})

describe('migration', () => {
  it.live('keeps an existing service on its original token and state', () =>
    Effect.gen(function* () {
      const config = yield* load('old', '{}')

      expect(config.tokenFile).toBe(join(root, 'old/.config/merge-queue/token'))
      expect(config.stateDir).toBe(join(root, 'old/.local/state/merge-queue'))
    })
  )
})
