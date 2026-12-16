import { Effect, FileSystem, Option, Schedule, Schema } from 'effect'
import { Executor, Job, Result, RunId, RunnerError, SlotExecutor } from '../protocol/run.ts'
import { Store } from '../store/store.ts'
import { lockState } from '../store/lock.ts'

const cancelled: Result = { state: 'cancelled' }

// One private FIFO slot. A claim survives a process crash: never replay an interrupted script.
export const runNext = (root: string, id: RunId) =>
  Effect.gen(function* () {
    const store = yield* Store
    const fs = yield* FileSystem.FileSystem
    const key = `pending/${id}`
    const job = yield* store.read(key, Job)

    if (Option.isNone(job)) return

    if (job.value.id !== id) return yield* new RunnerError({ message: 'Job id mismatch' })

    const worker = job.value.box === undefined ? yield* Executor : yield* SlotExecutor
    const prior = yield* store.read(`results/${id}`, Result)
    const claimed = yield* store.read(`started/${id}`, Schema.Boolean)
    const stop = store.read(`cancel/${id}`, Schema.Boolean).pipe(Effect.map(Option.isSome))

    const execute = Effect.gen(function* () {
      if (Option.isSome(claimed)) {
        return yield* new RunnerError({ message: 'Runner interrupted; submit again' })
      }

      if (yield* stop) return cancelled

      yield* store.write(`started/${id}`, Schema.Boolean, true)

      const cancellation = Effect.gen(function* () {
        while (!(yield* stop)) yield* Effect.sleep('500 millis')

        return cancelled
      })

      const work = worker.execute(job.value).pipe(
        Effect.timeout('30 minutes'),
        Effect.map((code): Result => ({ state: 'finished', code })),
        Effect.catchTag('TimeoutError', () => Effect.fail(new RunnerError({ message: 'Timeout' })))
      )

      return yield* Effect.raceFirst(work, cancellation)
    }).pipe(
      Effect.catchTag('RunnerError', error =>
        Effect.succeed<Result>({ state: 'failed', message: error.message })
      )
    )

    if (Option.isNone(prior)) {
      // Remember the exit before cleanup. A restart can retry removal without losing the exit.
      const finish = Effect.gen(function* () {
        const saved = yield* store.read(`finishing/${id}`, Result)
        const result = Option.isSome(saved) ? saved.value : yield* execute

        if (Option.isNone(saved)) yield* store.write(`finishing/${id}`, Result, result)

        if (Option.isNone(yield* store.read(`logs/${id}`, Schema.String))) {
          yield* worker.logs(id).pipe(
            Effect.timeout('30 seconds'),
            Effect.flatMap(log => store.write(`logs/${id}`, Schema.String, log)),
            Effect.catch(error => Effect.logWarning(`${id} logs: ${error.message}`))
          )
        }

        return result
      })

      const cleanup = worker.cleanup(id).pipe(Effect.timeout('30 seconds'))

      // Never free the single slot while a previous container could still be running.
      const remove = cleanup.pipe(
        Effect.tapError(error => Effect.logError(`${id} cleanup: ${error.message}`)),
        Effect.retry(Schedule.spaced('5 seconds'))
      )

      const result = yield* finish.pipe(
        Effect.onInterrupt(() =>
          cleanup.pipe(Effect.catch(error => Effect.logError(error.message)))
        ),
        Effect.tapError(() => remove)
      )

      yield* remove
      yield* store.write(`results/${id}`, Result, result)
    }

    yield* fs.remove(`${root}/${id}.tar`, { force: true })
    yield* store.remove(key)

    for (const folder of ['finishing', 'started', 'cancel']) yield* store.remove(`${folder}/${id}`)
  })

export const serveRunner = (root: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* lockState(root, process.pid)
      const store = yield* Store

      for (;;) {
        const pending = yield* store.list('pending').pipe(
          Effect.tapError(error => Effect.logError(error.message)),
          Effect.retry(Schedule.spaced('5 seconds'))
        )

        for (const key of pending) {
          const id = key.slice('pending/'.length)

          if (!Schema.is(RunId)(id)) continue

          yield* runNext(root, id).pipe(
            Effect.catch(error =>
              Effect.logError(`${id}: ${error.message}`).pipe(
                Effect.andThen(Effect.sleep('5 seconds'))
              )
            )
          )
        }

        yield* Effect.sleep('500 millis')
      }
    })
  )
