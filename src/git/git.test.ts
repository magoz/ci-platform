import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, assert } from 'vitest'
import { Duration, Effect, Layer, Option } from 'effect'
import { Sha } from '../github/types.ts'
import { Git, GitFailed, makeGit, MergeTree } from './git.ts'

// Real git in temporary repositories. No `GIT_*` variable reaches these helpers or the code under
// test (a pre-push hook sets `GIT_DIR`).
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

const root = mkdtempSync(join(tmpdir(), 'merge-queue-git-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

const run = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8'
  }).trim()

const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text)

/**
 * An `origin` (bare) with `main` (a.txt, b.txt), pull request 5's head (a.txt changed) as
 * `refs/pull/5/head`, and pull request 6's head (b.txt changed where main changed it too).
 */
const work = join(root, 'work')

const origin = join(root, 'origin.git')

run(root, 'init', '--quiet', '-b', 'main', work)

write(work, 'a.txt', 'a\n')

write(work, 'b.txt', 'b\n')

run(work, 'add', '.')

run(work, 'commit', '--quiet', '-m', 'base')

const base = Sha.make(run(work, 'rev-parse', 'HEAD'))

run(work, 'switch', '--quiet', '-c', 'pr5')

write(work, 'a.txt', 'a from pr5\n')

run(work, 'commit', '--quiet', '-am', 'pr5')

const pr5 = Sha.make(run(work, 'rev-parse', 'HEAD'))

run(work, 'switch', '--quiet', '-c', 'pr6', base)

write(work, 'b.txt', 'b from pr6\n')

run(work, 'commit', '--quiet', '-am', 'pr6')

const pr6 = Sha.make(run(work, 'rev-parse', 'HEAD'))

run(work, 'switch', '--quiet', 'main')

write(work, 'b.txt', 'b from main\n')

run(work, 'commit', '--quiet', '-am', 'main moves')

const tip = Sha.make(run(work, 'rev-parse', 'HEAD'))

run(root, 'clone', '--quiet', '--bare', work, origin)

run(origin, 'update-ref', 'refs/pull/5/head', pr5)

run(origin, 'update-ref', 'refs/pull/6/head', pr6)

// The code under test starts from an environment that would point git elsewhere.
const git = Layer.effect(Git)(makeGit({ ...cleanEnv, GIT_DIR: join(root, 'nowhere') })).pipe(
  Layer.provide(BunServices.layer)
)

const identity = { name: 'merge-queue', email: 'merge-queue@localhost' }

const fetched = (dir: string) =>
  Effect.gen(function* () {
    const g = yield* Git

    yield* g.ensureBare(dir, origin)
    yield* g.fetch(dir, [
      '+refs/heads/main:refs/remotes/origin/main',
      '+refs/pull/*/head:refs/pull/*/head'
    ])

    return g
  })

describe('Git', () => {
  it.live('makes its bare repository once, fetches, and resolves what it fetched', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-1')
      const g = yield* fetched(dir)

      yield* g.ensureBare(dir, origin)

      expect(yield* g.resolve(dir, 'refs/remotes/origin/main')).toEqual(Option.some(tip))
      expect(yield* g.resolve(dir, 'refs/pull/5/head')).toEqual(Option.some(pr5))
      expect(yield* g.resolve(dir, 'refs/pull/7/head')).toEqual(Option.none())
      expect(yield* g.isAncestor(dir, base, tip)).toBe(true)
      expect(yield* g.isAncestor(dir, pr5, tip)).toBe(false)
    }).pipe(Effect.provide(git))
  )

  it.live('builds the exact merge without a worktree, with both parents, and its changes', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-2')
      const g = yield* fetched(dir)

      const merged = yield* g.mergeTree(dir, tip, pr5)

      assert(MergeTree.$is('Clean')(merged), 'pr5 merges cleanly')

      const commit = yield* g.commitTree(dir, merged.tree, [tip, pr5], 'Merge pr5', identity)

      expect(run(dir, 'rev-list', '--parents', '-n', '1', commit).split(' ')).toEqual([
        commit,
        tip,
        pr5
      ])
      expect(yield* g.treeOf(dir, commit)).toBe(merged.tree)
      expect(yield* g.changedFiles(dir, tip, commit)).toEqual(['a.txt'])
      expect(yield* g.showFile(dir, commit, 'a.txt')).toEqual(Option.some('a from pr5\n'))
      expect(yield* g.showFile(dir, commit, 'b.txt')).toEqual(Option.some('b from main\n'))
      expect(yield* g.showFile(dir, commit, 'gone.txt')).toEqual(Option.none())
      expect(run(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', commit)).toBe(
        'merge-queue <merge-queue@localhost>|merge-queue <merge-queue@localhost>|Merge pr5'
      )
    }).pipe(Effect.provide(git))
  )

  it.live('reports a conflicting merge with the files that conflict', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-3')
      const g = yield* fetched(dir)

      expect(yield* g.mergeTree(dir, tip, pr6)).toEqual(MergeTree.Conflict({ files: ['b.txt'] }))
    }).pipe(Effect.provide(git))
  )

  it.live(
    'pushes a commit to a branch, forced, and deletes it only while its tip is expected',
    () =>
      Effect.gen(function* () {
        const dir = join(root, 'mirror-4')
        const gate = join(root, 'gate.git')
        const g = yield* fetched(dir)

        run(root, 'init', '--quiet', '--bare', gate)

        yield* g.push(dir, gate, pr5, 'refs/heads/gate/pr-5', true)
        yield* g.push(dir, gate, tip, 'refs/heads/gate/pr-5', true)

        expect(run(gate, 'rev-parse', 'refs/heads/gate/pr-5')).toBe(tip)

        // Another commit there (someone else's push): left as it is.
        expect(yield* g.deleteRemoteRef(dir, gate, 'refs/heads/gate/pr-5', pr5)).toBe(false)
        expect(run(gate, 'rev-parse', 'refs/heads/gate/pr-5')).toBe(tip)

        expect(yield* g.deleteRemoteRef(dir, gate, 'refs/heads/gate/pr-5', tip)).toBe(true)
        expect(run(gate, 'for-each-ref')).toBe('')

        // Gone already: nothing to do, no failure.
        expect(yield* g.deleteRemoteRef(dir, gate, 'refs/heads/gate/pr-5', tip)).toBe(false)
      }).pipe(Effect.provide(git))
  )

  it.live('fails typed, with the command and its last error line', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-5')
      const g = yield* fetched(dir)
      const failure = yield* Effect.flip(g.treeOf(dir, 'no-such-rev'))

      expect(failure).toBeInstanceOf(GitFailed)
      expect(failure).toMatchObject({
        args: ['rev-parse', '--verify', 'no-such-rev^{tree}'],
        exitCode: 128
      })
    }).pipe(Effect.provide(git))
  )

  it.live('points an existing bare repository at a new origin, and reads files exactly', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-6')
      const g = yield* Git

      run(root, 'init', '--quiet', '--bare', dir)
      run(dir, 'remote', 'add', 'origin', join(root, 'elsewhere.git'))

      yield* fetched(dir)

      expect(run(dir, 'config', 'remote.origin.url')).toBe(origin)
      // A missing path at a real revision is none; a missing revision is a failure.
      expect(yield* g.showFile(dir, tip, 'gone.txt')).toEqual(Option.none())
      expect(yield* Effect.flip(g.showFile(dir, 'no-such-rev', 'a.txt'))).toBeInstanceOf(GitFailed)
    }).pipe(Effect.provide(git))
  )

  it.live('tells a missing revision (none) from a failed git (no repository)', () =>
    Effect.gen(function* () {
      const g = yield* Git

      expect(yield* Effect.flip(g.resolve(join(root, 'no-repository'), 'HEAD'))).toBeInstanceOf(
        GitFailed
      )
    }).pipe(Effect.provide(git))
  )

  it.live('pushes past a hook that would refuse, and never waits for SSH', () =>
    Effect.gen(function* () {
      const dir = join(root, 'mirror-7')
      const gate = join(root, 'gate-7.git')
      const g = yield* fetched(dir)

      run(root, 'init', '--quiet', '--bare', gate)
      writeFileSync(join(dir, 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })

      yield* g.push(dir, gate, tip, 'refs/heads/gate/pr-5', true)

      expect(run(gate, 'rev-parse', 'refs/heads/gate/pr-5')).toBe(tip)

      // Nothing listens on port 1: SSH fails at once, in batch mode, and git with it.
      yield* g.ensureBare(dir, 'ssh://git@127.0.0.1:1/x.git')

      expect(
        yield* Effect.flip(g.fetch(dir, ['+refs/heads/main:refs/remotes/origin/main']))
      ).toBeInstanceOf(GitFailed)
    }).pipe(Effect.provide(git))
  )

  it.live('fails a call past its time limit, typed', () =>
    Effect.gen(function* () {
      const g = yield* Git
      const failure = yield* Effect.flip(g.treeOf(root, 'HEAD'))

      expect(failure).toBeInstanceOf(GitFailed)
      expect(failure.message).toMatch(/^timed out after /u)
    }).pipe(
      Effect.provide(
        Layer.effect(Git)(makeGit(cleanEnv, { local: Duration.zero, remote: Duration.zero })).pipe(
          Layer.provide(BunServices.layer)
        )
      )
    )
  )
})
