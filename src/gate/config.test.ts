import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { Git, makeGit } from '../git/git.ts'
import {
  defaultRepoConfig,
  isCiDefinitionPath,
  readRepoConfig,
  RepoConfigInvalid
} from './config.ts'
import { git } from './testing/scenario.ts'

const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

const services = Layer.effect(Git)(makeGit(cleanEnv)).pipe(Layer.provide(BunServices.layer))

/**
 * A commit in a fresh repository with `.github/merge-queue.json` holding `text` (none when
 * undefined).
 */
const commitWith = (text: string | undefined) => {
  const work = mkdtempSync(join(tmpdir(), 'merge-queue-config-'))

  git(work, 'init', '--quiet', '-b', 'main')
  mkdirSync(join(work, '.github'))
  writeFileSync(join(work, 'README.md'), 'x\n')

  if (text !== undefined) writeFileSync(join(work, '.github', 'merge-queue.json'), text)

  git(work, 'add', '.')
  git(work, 'commit', '--quiet', '-m', 'config')

  return work
}

describe('readRepoConfig', () => {
  it.live("is web's gate without a file, and the file's fields over it with one", () =>
    Effect.gen(function* () {
      expect(yield* readRepoConfig(commitWith(undefined), 'HEAD')).toEqual(defaultRepoConfig)

      const config = yield* readRepoConfig(
        commitWith(
          JSON.stringify({ reviewStatus: null, deploy: null, requiredJobs: ['static', 'test'] })
        ),
        'HEAD'
      )

      expect(config).toEqual({
        ...defaultRepoConfig,
        reviewStatus: null,
        deploy: null,
        requiredJobs: ['static', 'test']
      })
    }).pipe(Effect.provide(services))
  )

  it.live('ignores runnerLabels, the retired minter’s labels a file may still carry', () =>
    Effect.gen(function* () {
      const config = yield* readRepoConfig(
        commitWith(
          JSON.stringify({ runnerLabels: { full: 'box', light: 'box-light' }, deploy: null })
        ),
        'HEAD'
      )

      expect(config).toEqual({ ...defaultRepoConfig, deploy: null })
    }).pipe(Effect.provide(services))
  )

  it.live('refuses a key it does not know (a typo), a wrong type, and broken JSON', () =>
    Effect.gen(function* () {
      for (const text of ['{"requiredJob": ["static"]}', '{"mergeMethod": "fast-forward"}', '{']) {
        expect(yield* Effect.flip(readRepoConfig(commitWith(text), 'HEAD'))).toBeInstanceOf(
          RepoConfigInvalid
        )
      }
    }).pipe(Effect.provide(services))
  )
})

describe('isCiDefinitionPath', () => {
  it('matches folder prefixes and one-segment globs, nothing wider', () => {
    const paths = [
      '.github/workflows/verify.yml',
      'vitest.config.ts',
      'vitest.workers.config.ts',
      'playwright.config.ts',
      'src/vitest.config.ts',
      'docs/.github.md'
    ]

    expect(paths.map(path => isCiDefinitionPath(defaultRepoConfig, path))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false
    ])
  })
})
