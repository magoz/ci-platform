import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Layer, Option, Ref } from 'effect'
import { GitHubRequestFailed } from '../github/errors.ts'
import { emptyWorld, fakeGitHub } from '../github/testing/fake-github.ts'
import type { FakeWorld } from '../github/testing/fake-github.ts'
import { jobFixture, runFixture, sha } from '../github/testing/fixtures.ts'
import { defaultRepoConfig } from './config.ts'
import type { RepoConfig } from './config.ts'
import { watchDeploy } from './deploy.ts'
import { GateEnv } from './env.ts'
import { memoryJournal } from './journal.ts'
import { fastTimings, repo } from './testing/scenario.ts'

const squash = sha('5')

/** Main's push run of the squash, as GitHub lists it: created an hour before the watch. */
const pushRun = (status: string, conclusion: string | null) =>
  runFixture(repo, 500, 'verify.yml', {
    event: 'push',
    head_branch: 'main',
    head_sha: squash,
    status,
    conclusion,
    created_at: new Date(Date.now() - 3_600_000).toISOString()
  })

const deployJob = jobFixture(9, 'deploy-production', 'success', {
  steps: [{ name: 'Smoke check', status: 'completed', conclusion: 'failure' }]
})

const world = (run: ReturnType<typeof pushRun>): FakeWorld => ({
  ...emptyWorld,
  runs: new Map([[500, run]]),
  jobs: new Map([[500, [deployJob]]])
})

/** The watch over `initial`, with `known`: its outcome, the calls, and the runs it reported. */
const watch = (
  initial: FakeWorld,
  known: Option.Option<number> = Option.none(),
  config: RepoConfig = defaultRepoConfig,
  given?: Effect.Success<ReturnType<typeof fakeGitHub>>
) =>
  Effect.gen(function* () {
    const fake = given ?? (yield* fakeGitHub(initial))
    const journal = yield* memoryJournal()
    const found = yield* Ref.make<ReadonlyArray<number>>([])

    const env = Layer.succeed(GateEnv)({
      mirror: () => '/nowhere',
      remote: () => '/nowhere',
      identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
      timings: { ...fastTimings, findRun: Duration.millis(300), deployCap: Duration.millis(300) }
    })

    const outcome = yield* watchDeploy(repo, squash, config, known, run =>
      Ref.update(found, list => [...list, run])
    ).pipe(Effect.provide(Layer.mergeAll(fake.layer, journal.layer, env)))

    return {
      outcome,
      operations: (yield* fake.ledger).map(call => call.operation),
      found: yield* Ref.get(found)
    }
  })

describe('watchDeploy', () => {
  it.live("finds main's push run by its commit, however old, and reports the job and smoke", () =>
    Effect.gen(function* () {
      const result = yield* watch(world(pushRun('completed', 'success')))

      expect(result.outcome).toEqual({
        run: 500,
        conclusion: 'success',
        smoke: 'failure',
        detail: 'deploy-production success, smoke failure'
      })
      expect(result.found).toEqual([500])
    })
  )

  it.live('waits for a run it already found, without looking for it again', () =>
    Effect.gen(function* () {
      const result = yield* watch(world(pushRun('completed', 'success')), Option.some(500))

      expect(result.outcome.run).toBe(500)
      expect(result.operations).not.toContain('listRuns')
    })
  )

  it.live('stops waiting past its deadline, and never cancels the push run', () =>
    Effect.gen(function* () {
      const result = yield* watch(world(pushRun('in_progress', null)))

      expect(result.outcome).toMatchObject({ run: 500, conclusion: 'timed-out' })
      // The pull request is merged: queueing it again would be refused, so the detail says not to.
      expect(result.outcome.detail).toMatch(/: the pull request is merged \(queueing it again is/u)
      expect(result.outcome.detail).not.toMatch(/then queue it again/u)
      expect(result.operations).not.toContain('forceCancelRun')
    })
  )

  it.live('says when no push run appears, and when the repository deploys nothing', () =>
    Effect.gen(function* () {
      expect((yield* watch(emptyWorld)).outcome).toMatchObject({
        run: null,
        conclusion: 'not-found'
      })
      expect(
        (yield* watch(emptyWorld, Option.none(), { ...defaultRepoConfig, deploy: null })).outcome
      ).toEqual({
        run: null,
        conclusion: 'none',
        smoke: 'none',
        detail: 'the repository deploys nothing'
      })
    })
  )

  it.live('says unknown, not not-found, when GitHub fails the lookup', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub(emptyWorld)

      yield* fake.failNext(
        'listRuns',
        new GitHubRequestFailed({ method: 'GET', path: 'runs', status: 404, message: 'Not Found' })
      )

      const result = yield* watch(emptyWorld, Option.none(), defaultRepoConfig, fake)

      expect(result.outcome).toMatchObject({ run: null, conclusion: 'unknown' })
      expect(result.outcome.detail).toMatch(/GitHub answered 404/u)
    })
  )
})
