import { assert, describe, expect, it } from '@effect/vitest'
import { Context, Duration, Effect, Layer, Stream } from 'effect'
import { jobFixture, runFixture } from '../github/testing/fixtures.ts'
import { makeScenario, repo, runScenario } from '../gate/testing/scenario.ts'
import { GateOutcome } from '../gate/model.ts'
import { makeMemoryStore, Store } from '../store/store.ts'
import { DeployWatch, EntryState } from './entry.ts'
import { GatesLive } from './gates.ts'
import { mergeQueuesLayer, MergeQueues } from './queues.ts'

// The queues over the real gate pipeline: real git on temporary repositories, the fake GitHub.
describe('MergeQueues with the gate pipeline', () => {
  it.live('gates a request to Merged, then watches its deploy as a task of its own', () =>
    Effect.gen(function* () {
      const scenario = makeScenario()

      const { services } = yield* runScenario(scenario, {
        push: sha => ({
          run: runFixture(repo, 500, 'verify.yml', {
            event: 'push',
            head_branch: 'main',
            head_sha: sha,
            status: 'completed',
            conclusion: 'success'
          }),
          jobs: [
            jobFixture(9, 'deploy-production', 'success', {
              steps: [{ name: 'Smoke check', status: 'completed', conclusion: 'success' }]
            })
          ]
        })
      })

      const store = yield* makeMemoryStore

      const context = yield* Layer.build(
        mergeQueuesLayer({ repos: [repo], keepEnded: Duration.days(14) }).pipe(
          Layer.provide(
            Layer.mergeAll(Layer.succeed(Store)(store), GatesLive.pipe(Layer.provide(services)))
          )
        )
      )

      const queues = Context.get(context, MergeQueues)
      const queued = yield* queues.enqueue({ ...scenario.request, watchDeploy: true }, 'normal')

      const state = yield* queues.changes.pipe(
        Stream.filter(current => {
          const deploy = current.entries.get(queued.id)?.deploy

          return deploy !== null && deploy !== undefined && DeployWatch.guards.Watched(deploy)
        }),
        Stream.runHead,
        Effect.timeout(Duration.seconds(20)),
        Effect.flatMap(Effect.fromOption)
      )

      const entry = state.entries.get(queued.id)

      assert(entry !== undefined && EntryState.guards.Ended(entry.state), 'the entry ended')
      expect(GateOutcome.guards.Merged(entry.state.outcome)).toBe(true)
      expect(entry.facts).toMatchObject({
        title: expect.any(String),
        gateRun: 101,
        merged: expect.any(String)
      })
      assert(entry.deploy !== null && DeployWatch.guards.Watched(entry.deploy), 'it was watched')
      expect(entry.deploy.outcome).toMatchObject({
        run: 500,
        conclusion: 'success',
        smoke: 'success'
      })
      expect(state.queues.get(repo)).toEqual({ repo, running: null, waiting: [] })

      const lines = yield* queues.log(queued.id)

      expect(lines.some(line => line.includes('gate run 101 passed'))).toBe(true)
      expect(lines.some(line => line.includes('deploy run 500'))).toBe(true)
    })
  )
})
