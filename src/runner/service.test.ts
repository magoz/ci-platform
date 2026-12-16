import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema } from 'effect'
import { Executor, Job, Result, RunId, RunnerError, SlotExecutor } from '../protocol/run.ts'
import { makeMemoryStore, Store } from '../store/store.ts'
import { runNext } from './service.ts'

const id = RunId.make(`run-1797406160896-${'a'.repeat(32)}`)

const job = { id, sha: 'a'.repeat(40), script: 'node --test' }

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const store = yield* makeMemoryStore
  const started = yield* Deferred.make<void>()
  const calls: string[] = []

  yield* store.write(`pending/${id}`, Job, job)

  const run = runNext(root, id).pipe(
    Effect.provideService(Store, store),
    Effect.provide(
      Layer.succeed(SlotExecutor)({
        execute: () => Effect.succeed(17),
        cleanup: () => Effect.void,
        logs: () => Effect.succeed('slot log')
      })
    ),
    Effect.provideService(Executor, {
      execute: input =>
        Effect.gen(function* () {
          calls.push(input.sha)
          yield* Deferred.succeed(started, undefined)

          return yield* Effect.never
        }),
      cleanup: name =>
        Effect.sync(() => {
          calls.push(`removed ${name}`)
        }),
      logs: () => Effect.fail(new RunnerError({ message: 'Docker logs unavailable' }))
    })
  )

  return { store, started, calls, run, result: store.read(`results/${id}`, Result) }
})

describe('private runner', () => {
  it.live('only an explicit slot job uses the slot executor and its logs', () =>
    Effect.gen(function* () {
      const { store, run, calls, result } = yield* fixture

      yield* store.write(`pending/${id}`, Job, { ...job, box: 'b'.repeat(32) })
      yield* run
      expect(yield* result).toEqual(Option.some({ state: 'finished', code: 17 }))
      expect(yield* store.read(`logs/${id}`, Schema.String)).toEqual(Option.some('slot log'))
      expect(calls).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('a restart during cleanup preserves the exit even if logs are unavailable', () =>
    Effect.gen(function* () {
      const { store, run, calls, result } = yield* fixture
      const exit = { state: 'finished', code: 7 } satisfies Result

      yield* store.write(`started/${id}`, Schema.Boolean, true)
      yield* store.write(`finishing/${id}`, Result, exit)
      yield* run
      expect(calls).toEqual([`removed ${id}`])
      expect(yield* result).toEqual(Option.some(exit))
      expect(yield* store.list('started')).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('a cancellation during execution removes the job and never runs it again', () =>
    Effect.gen(function* () {
      const { run, store, started, calls, result } = yield* fixture
      const worker = yield* run.pipe(Effect.forkChild)

      yield* Deferred.await(started)
      yield* store.write(`cancel/${id}`, Schema.Boolean, true)
      yield* Fiber.join(worker)
      yield* run
      expect(calls).toEqual([job.sha, `removed ${id}`])
      expect(yield* result).toEqual(Option.some({ state: 'cancelled' }))
      expect(yield* store.list('pending')).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('a restart cleans up a claimed job instead of executing it twice', () =>
    Effect.gen(function* () {
      const { store, run, calls, result } = yield* fixture

      yield* store.write(`started/${id}`, Schema.Boolean, true)
      yield* run
      expect(calls).toEqual([`removed ${id}`])
      expect(Option.getOrUndefined(yield* result)?.state).toBe('failed')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
