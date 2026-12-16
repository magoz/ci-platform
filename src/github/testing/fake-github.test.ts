import { describe, expect, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { GitHub } from '../api.ts'
import { GitHubUnreachable } from '../errors.ts'
import { branchKey, emptyWorld, fakeGitHub, pullKey } from './fake-github.ts'
import { RepoName } from '../types.ts'
import { pullFixture, runFixture, sha } from './fixtures.ts'

const repo = RepoName.make('acme/web')

const world = {
  ...emptyWorld,
  pulls: new Map([[pullKey(repo, 5), pullFixture(5, sha('b'))]]),
  runs: new Map([
    [
      10,
      runFixture(repo, 10, 'verify.yml', {
        head_branch: 'gate/pr-5',
        status: 'completed',
        conclusion: 'success'
      })
    ],
    [11, runFixture(repo, 11, 'verify.yml', { head_branch: 'gate/pr-5', status: 'in_progress' })],
    [12, runFixture(repo, 12, 'fast.yml', { head_branch: 'gate/pr-5' })]
  ]),
  branches: new Map([[branchKey(repo, 'main'), sha('0')]])
}

describe('the fake GitHub', () => {
  it.effect('answers from its world, newest runs first, and 404s what it lacks', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub(world)

      yield* Effect.gen(function* () {
        const github = yield* GitHub

        expect((yield* github.pullRequest(repo, 5)).head.sha).toBe(sha('b'))
        expect(
          (yield* github.listRuns(repo, { workflow: 'verify.yml', branch: 'gate/pr-5' })).map(
            run => run.id
          )
        ).toEqual([11, 10])
        expect(yield* github.branchTip(repo, 'main')).toEqual(Option.some(sha('0')))
        expect(yield* github.branchTip(repo, 'gone')).toEqual(Option.none())
        expect((yield* Effect.flip(github.pullRequest(repo, 6)))._tag).toBe('GitHubRequestFailed')
      }).pipe(Effect.provide(fake.layer))

      expect((yield* fake.ledger).map(call => call.operation)).toEqual([
        'pullRequest',
        'listRuns',
        'branchTip',
        'branchTip',
        'pullRequest'
      ])
    })
  )

  it.effect('merges only an open PR at the head asked for, then moves its base branch', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub(world, { merge: () => Effect.succeed(sha('c')) })

      yield* Effect.gen(function* () {
        const github = yield* GitHub
        const input = { method: 'squash', title: 't', message: 'm' } as const

        expect(
          yield* Effect.flip(github.merge(repo, 5, { ...input, sha: sha('d') }))
        ).toMatchObject({
          status: 409
        })
        expect(yield* github.merge(repo, 5, { ...input, sha: sha('b') })).toEqual({
          merged: true,
          sha: sha('c')
        })
        expect(
          yield* Effect.flip(github.merge(repo, 5, { ...input, sha: sha('b') }))
        ).toMatchObject({
          status: 405
        })
      }).pipe(Effect.provide(fake.layer))

      const after = yield* fake.world

      expect(after.pulls.get(pullKey(repo, 5))).toMatchObject({ state: 'closed', merged: true })
      expect(after.branches.get(branchKey(repo, 'main'))).toBe(sha('c'))
    })
  )

  it.effect(
    'dispatches through the test’s handler, cancels only a live run, fails on request',
    () =>
      Effect.gen(function* () {
        const fake = yield* fakeGitHub(world, {
          dispatch: () => Effect.succeedSome(99)
        })

        yield* fake.failNext(
          'run',
          new GitHubUnreachable({ method: 'GET', path: 'runs/10', message: 'down' })
        )

        yield* Effect.gen(function* () {
          const github = yield* GitHub

          expect(
            yield* github.dispatch(repo, 'verify.yml', 'gate/pr-5', { runner: 'box' })
          ).toEqual(Option.some(99))

          yield* github.forceCancelRun(repo, 11)
          yield* github.forceCancelRun(repo, 10)

          expect((yield* Effect.flip(github.run(repo, 10)))._tag).toBe('GitHubUnreachable')
          expect((yield* github.run(repo, 11)).conclusion).toBe('cancelled')
          expect((yield* github.run(repo, 10)).conclusion).toBe('success')
        }).pipe(Effect.provide(fake.layer))

        expect((yield* fake.ledger)[0]).toEqual({
          operation: 'dispatch',
          args: 'acme/web verify.yml gate/pr-5 {"runner":"box"}'
        })
      })
  )
})
