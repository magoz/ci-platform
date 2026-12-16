import { assert, describe, expect, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber, Layer, Option, Result } from 'effect'
import { GitHubRequestFailed } from '../github/errors.ts'
import { emptyWorld, fakeGitHub } from '../github/testing/fake-github.ts'
import { jobFixture, runFixture } from '../github/testing/fixtures.ts'
import { GateEnv } from './env.ts'
import { memoryJournal } from './journal.ts'
import { admittedAt, cancelConfirmed, failedJobs, labelsFor, poolOf, waitForRun } from './runs.ts'
import { fastTimings, repo } from './testing/scenario.ts'

const labels = { full: 'box', light: 'box-light' }

describe('admittedAt', () => {
  it('is the earliest start of a job on a full box runner: not skipped, light or hosted', () => {
    const jobs = [
      jobFixture(1, 'quarantine-plan', 'success', {
        labels: ['self-hosted', 'box-light'],
        started_at: '2026-12-08T10:00:00Z'
      }),
      jobFixture(2, 'gate-verified', 'skipped', { started_at: '2026-12-08T10:00:01Z' }),
      jobFixture(3, 'unit', null, { started_at: '2026-12-08T10:05:00Z' }),
      jobFixture(4, 'static', null, { started_at: '2026-12-08T10:04:00Z' }),
      jobFixture(5, 'e2e', null, { status: 'queued', started_at: null }),
      // Queued for a runner: GitHub already gives it a start, earlier than any real one.
      jobFixture(7, 'db', null, { status: 'queued', started_at: '2026-12-08T09:58:00Z' }),
      // A job on GitHub's runners (`gate-verified`'s kind) starts at once: not the machine's.
      jobFixture(6, 'gate-verified', 'success', {
        labels: ['ubuntu-latest'],
        started_at: '2026-12-08T09:59:00Z'
      })
    ]

    expect(admittedAt(jobs, labels)).toEqual(Option.some(Date.parse('2026-12-08T10:04:00Z')))
    expect(admittedAt(jobs.slice(0, 2), labels)).toEqual(Option.none())
  })

  it("is a heavy scale set's first start on the listener: its tail and light are not", () => {
    const listener = labelsFor(labels, 'acme/web')

    expect(listener.sets).toEqual(['web-gate', 'web-normal'])
    // The box's CI_LISTENER_SET_TAG names its sets (the proofs' `proof`).
    expect(labelsFor(labels, 'acme/web', 'proof').sets).toEqual([
      'web-proof-gate',
      'web-proof-normal'
    ])

    const jobs = [
      jobFixture(1, 'test', 'success', {
        labels: ['web-tail'],
        started_at: '2026-12-10T10:00:00Z'
      }),
      jobFixture(2, 'fast-unit', null, {
        labels: ['web-light'],
        started_at: '2026-12-10T10:01:00Z'
      }),
      jobFixture(3, 'static', null, { labels: ['web-gate'], started_at: '2026-12-10T10:03:00Z' }),
      jobFixture(4, 'unit (all)', null, {
        labels: ['web-gate'],
        status: 'queued',
        started_at: null
      })
    ]

    expect(admittedAt(jobs, listener)).toEqual(Option.some(Date.parse('2026-12-10T10:03:00Z')))
    // Without the sets (before this), a listener's gate run was never admitted: its queue cap ran.
    expect(admittedAt(jobs, labels)).toEqual(Option.none())
    expect(
      admittedAt(
        [jobFixture(5, 'db', null, { labels: ['web-normal'], started_at: '2026-12-10T10:02:00Z' })],
        listener
      )
    ).toEqual(Option.some(Date.parse('2026-12-10T10:02:00Z')))
  })
})

describe('poolOf', () => {
  const listener = labelsFor(labels, 'acme/notes')

  it("is the listener's when a job asks for its heavy sets, the minter's for its labels", () => {
    const hosted = jobFixture(1, 'gate-verified', 'skipped', { labels: ['ubuntu-latest'] })

    expect(
      poolOf([hosted, jobFixture(2, 'static', null, { labels: ['notes-gate'] })], listener)
    ).toEqual(Option.some('listener'))
    // Step 4's window: notes in the listener's repos, its BOX_POOL not flipped: the minter's.
    expect(poolOf([hosted, jobFixture(2, 'static', null)], listener)).toEqual(Option.some('minter'))
    expect(
      poolOf([jobFixture(3, 'fast-unit', null, { labels: ['self-hosted', 'box-light'] })], listener)
    ).toEqual(Option.some('minter'))

    // Any of its four sets: a run whose listed machine jobs are its tail or light ones is the
    // listener's too.
    for (const set of ['notes-tail', 'notes-light']) {
      expect(poolOf([hosted, jobFixture(2, 'test', null, { labels: [set] })], listener)).toEqual(
        Option.some('listener')
      )
    }

    expect(labelsFor(labels, 'acme/notes', 'proof').listenerSets).toEqual([
      'notes-proof-gate',
      'notes-proof-normal',
      'notes-proof-tail',
      'notes-proof-light'
    ])
    // A set of another repository's is not this one's: the minter's labels decide, or none.
    expect(poolOf([jobFixture(2, 'static', null, { labels: ['web-gate'] })], listener)).toEqual(
      Option.none()
    )
    // No machine job listed yet: none (the minter's rule meanwhile).
    expect(poolOf([hosted], listener)).toEqual(Option.none())
    expect(poolOf([], listener)).toEqual(Option.none())
  })
})

describe('failedJobs', () => {
  it('names each required job that did not succeed, a missing one included', () => {
    const jobs = [jobFixture(1, 'static', 'success'), jobFixture(2, 'test', 'failure')]

    expect(failedJobs(jobs, ['static', 'test', 'e2e'])).toEqual(['test', 'e2e'])
  })
})

const notFound = (path: string) =>
  new GitHubRequestFailed({ method: 'GET', path, status: 404, message: 'Not Found' })

/**
 * `waitForRun` of run 7 (completed, green) dispatched `ago` before, after GitHub answered 404 to
 * the reads `misses` names (in order), with a grace of `grace`: its outcome and log.
 */
const waitAfter = (
  misses: ReadonlyArray<'run' | 'runJobs'>,
  grace: Duration.Duration,
  ago: Duration.Duration = Duration.zero
) =>
  Effect.gen(function* () {
    const fake = yield* fakeGitHub({
      ...emptyWorld,
      runs: new Map([
        [7, runFixture(repo, 7, 'verify.yml', { status: 'completed', conclusion: 'success' })]
      ]),
      jobs: new Map([[7, [jobFixture(1, 'static', 'success')]]])
    })

    for (const operation of misses) {
      yield* fake.failNext(operation, notFound(`runs/7${operation === 'runJobs' ? '/jobs' : ''}`))
    }

    const journal = yield* memoryJournal()

    const env = Layer.succeed(GateEnv)({
      mirror: () => '/nowhere',
      remote: () => '/nowhere',
      identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
      timings: { ...fastTimings, notFoundGrace: grace }
    })

    const since = Date.now() - Duration.toMillis(ago)

    const outcome = yield* waitForRun(repo, 7, {
      stage: 'gate',
      since,
      queueCap: Option.some(fastTimings.queueCap),
      runCap: fastTimings.runCap,
      labels,
      cancelOnTimeout: true,
      onAdmitted: () => Effect.void
    }).pipe(Effect.provide(Layer.mergeAll(fake.layer, journal.layer, env)), Effect.result)

    return { outcome, lines: yield* journal.lines }
  })

describe('waitForRun', () => {
  it.live('reads again a run or its jobs GitHub answers 404 for right after the dispatch', () =>
    Effect.gen(function* () {
      const { outcome, lines } = yield* waitAfter(
        ['runJobs', 'run', 'runJobs'],
        Duration.seconds(1)
      )

      expect(outcome._tag).toBe('Success')
      expect(lines.filter(line => line.includes('not readable yet'))).toHaveLength(1)
      expect(lines.some(line => line.includes('now readable'))).toBe(true)
    })
  )

  it.live('stops and cancels a rejected gate before the queue timeout', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub({
        ...emptyWorld,
        runs: new Map([[7, runFixture(repo, 7, 'verify.yml', { status: 'queued' })]])
      })

      const journal = yield* memoryJournal()

      const env = Layer.succeed(GateEnv)({
        mirror: () => '/nowhere',
        remote: () => '/nowhere',
        identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
        timings: fastTimings,
        denial: () => 'runner denied: untrusted workflow'
      })

      const outcome = yield* waitForRun(repo, 7, {
        stage: 'gate',
        since: Date.now(),
        queueCap: Option.some(fastTimings.queueCap),
        runCap: fastTimings.runCap,
        labels,
        cancelOnTimeout: true,
        onAdmitted: () => Effect.void
      }).pipe(Effect.provide(Layer.mergeAll(fake.layer, journal.layer, env)), Effect.result)

      expect(outcome._tag).toBe('Failure')
      expect(yield* journal.lines).toContain(
        'run 7 runner denied: untrusted workflow: force-cancelled'
      )
    })
  )

  it.live('tells the run’s pool once its jobs say it', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub({
        ...emptyWorld,
        runs: new Map([[7, runFixture(repo, 7, 'verify.yml', { status: 'in_progress' })]]),
        jobs: new Map([
          [
            7,
            [
              jobFixture(1, 'gate-verified', 'skipped', { labels: ['ubuntu-latest'] }),
              jobFixture(2, 'static', null, { labels: ['web-gate'], status: 'queued' })
            ]
          ]
        ])
      })

      const journal = yield* memoryJournal()
      const told = yield* Deferred.make<'listener' | 'minter'>()

      const env = Layer.succeed(GateEnv)({
        mirror: () => '/nowhere',
        remote: () => '/nowhere',
        identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
        timings: fastTimings
      })

      const waiting = yield* waitForRun(repo, 7, {
        stage: 'gate',
        since: Date.now(),
        queueCap: Option.some(fastTimings.queueCap),
        runCap: fastTimings.runCap,
        labels: labelsFor(labels, 'acme/web'),
        cancelOnTimeout: false,
        onAdmitted: () => Effect.void,
        onPool: pool => Deferred.succeed(told, pool).pipe(Effect.asVoid)
      }).pipe(Effect.provide(Layer.mergeAll(fake.layer, journal.layer, env)), Effect.forkChild)

      expect(yield* Deferred.await(told)).toBe('listener')

      yield* Fiber.interrupt(waiting)
    })
  )

  it.live('fails on a 404 once the run was read, within the grace too', () =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub({
        ...emptyWorld,
        runs: new Map([[7, runFixture(repo, 7, 'verify.yml', { status: 'in_progress' })]]),
        // Admitted just now: no deadline near.
        jobs: new Map([
          [7, [jobFixture(1, 'static', null, { started_at: new Date().toISOString() })]]
        ])
      })

      const journal = yield* memoryJournal()

      const env = Layer.succeed(GateEnv)({
        mirror: () => '/nowhere',
        remote: () => '/nowhere',
        identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
        timings: { ...fastTimings, notFoundGrace: Duration.minutes(1) }
      })

      const waiting = yield* waitForRun(repo, 7, {
        stage: 'gate',
        since: Date.now(),
        queueCap: Option.some(fastTimings.queueCap),
        runCap: fastTimings.runCap,
        labels,
        cancelOnTimeout: true,
        onAdmitted: () => Effect.void
      }).pipe(
        Effect.provide(Layer.mergeAll(fake.layer, journal.layer, env)),
        Effect.result,
        Effect.forkChild
      )

      // Once the run and its jobs were read, the run is gone: a real 404.
      yield* fake.ledger.pipe(
        Effect.repeat({ until: calls => calls.some(call => call.operation === 'runJobs') })
      )
      yield* fake.failNext('run', notFound('runs/7'))

      const outcome = yield* Fiber.join(waiting)

      // The 404 itself, not a deadline later.
      assert(Result.isFailure(outcome), 'the wait failed')
      expect(outcome.failure).toBeInstanceOf(GitHubRequestFailed)
    })
  )

  it.live('fails on a 404 once the grace after the dispatch is spent', () =>
    Effect.gen(function* () {
      const late = yield* waitAfter(['runJobs'], Duration.seconds(1), Duration.seconds(2))

      expect(late.outcome._tag).toBe('Failure')

      // Without the grace, the first 404 (#848's, 4 s after its dispatch) ends the wait.
      const none = yield* waitAfter(['runJobs'], Duration.zero)

      expect(none.outcome._tag).toBe('Failure')
    })
  )
})

describe('cancelConfirmed', () => {
  /**
   * Run 7 queued, letting `ignores` force-cancels pass, its force-cancels first failing with
   * `failures`, dispatched `dispatchedAt`: the result (or the failure) and the calls.
   */
  const cancel = (
    ignores: number,
    failures: ReadonlyArray<GitHubRequestFailed> = [],
    dispatchedAt?: number
  ) =>
    Effect.gen(function* () {
      const fake = yield* fakeGitHub({
        ...emptyWorld,
        runs: new Map([[7, runFixture(repo, 7, 'verify.yml')]]),
        ignoresCancels: new Map([[7, ignores]])
      })

      for (const failure of failures) yield* fake.failNext('forceCancelRun', failure)

      const env = Layer.succeed(GateEnv)({
        mirror: () => '/nowhere',
        remote: () => '/nowhere',
        identity: { name: 'merge-queue', email: 'merge-queue@localhost' },
        timings: fastTimings
      })

      const how = yield* cancelConfirmed(repo, 7, dispatchedAt).pipe(
        Effect.provide(Layer.mergeAll(fake.layer, env)),
        Effect.result
      )

      return { how, operations: (yield* fake.ledger).map(call => call.operation) }
    })

  it.live('force-cancels and reads the run back; once more if it held; says if it stays', () =>
    Effect.gen(function* () {
      expect(yield* cancel(0)).toEqual({
        how: Result.succeed('force-cancelled'),
        operations: ['forceCancelRun', 'run']
      })
      expect(yield* cancel(1)).toEqual({
        how: Result.succeed('force-cancelled (second try)'),
        operations: ['forceCancelRun', 'run', 'forceCancelRun', 'run']
      })
      expect((yield* cancel(2)).how).toEqual(Result.succeed('still queued after two force-cancels'))
    })
  )

  it.live(
    'reads back a run that ended (409); tries a 404 again within the grace, not past it',
    () =>
      Effect.gen(function* () {
        const conflict = new GitHubRequestFailed({
          method: 'POST',
          path: 'runs/7/force-cancel',
          status: 409,
          message: 'Cannot cancel a workflow run that is completed'
        })

        // GitHub says the run ended: read back, the second force-cancel ends the fake's queued run.
        expect((yield* cancel(0, [conflict])).how).toEqual(
          Result.succeed('force-cancelled (second try)')
        )

        const missing = notFound('runs/7/force-cancel')
        const young = yield* cancel(0, [missing], Date.now())

        expect(young).toEqual({
          how: Result.succeed('force-cancelled'),
          operations: ['forceCancelRun', 'forceCancelRun', 'run']
        })

        // No dispatch time (or past the grace): the 404 is an answer.
        expect(Result.isFailure((yield* cancel(0, [missing])).how)).toBe(true)
        expect(Result.isFailure((yield* cancel(0, [missing], Date.now() - 60_000)).how)).toBe(true)
      })
  )
})
