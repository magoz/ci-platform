import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Layer, Option, Schema } from 'effect'
import { fileStoreLayer } from './store.ts'

/** Another process holds the state folder: its pid, as it wrote it. */
export class StateLocked extends Schema.TaggedError<StateLocked>()('StateLocked', {
  root: Schema.String,
  pid: Schema.optionalKey(Schema.Int)
}) {
  override get message() {
    return `${this.root} is held by another ci serve (pid ${this.pid ?? 'unknown'})`
  }
}

/** The state folder's lock could not be taken: why. */
export class StateLockFailed extends Schema.TaggedError<StateLockFailed>()('StateLockFailed', {
  root: Schema.String,
  message: Schema.String
}) {}

// flock(2): an exclusive lock, failing at once when another open file holds it.
const lockExclusive = 2

const lockNonBlocking = 4

// fcntl(2): the descriptor's flags, set close-on-exec (Bun's `openSync` does not set O_CLOEXEC:
// without it, every git and gh the service starts would hold the lock open after it died).
const setDescriptorFlags = 2

const closeOnExec = 1

// libc's `flock` and `fcntl`, loaded once, on first use (Linux: box).
let libc: ReturnType<typeof loadLibc> | undefined

const loadLibc = () =>
  dlopen('libc.so.6', {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 }
  })

const symbols = () => {
  libc ??= loadLibc()

  return libc.symbols
}

const flock = (fd: number) => symbols().flock(fd, lockExclusive | lockNonBlocking) === 0

const keepFromChildren = (fd: number) => symbols().fcntl(fd, setDescriptorFlags, closeOnExec) === 0

const holderOf = (file: string) =>
  Effect.try({ try: () => readFileSync(file, 'utf8'), catch: () => 'unreadable' }).pipe(
    Effect.map(text => Option.liftPredicate(Number.parseInt(text.trim(), 10), Number.isInteger)),
    Effect.orElseSucceed(Option.none<number>)
  )

/**
 * The state folder `root`, held by this process for the scope: `serve.lock` opened and locked with
 * `flock` (exclusive, not waiting), so one process only writes `merge-queue`'s state. The kernel
 * releases the lock when the process ends however it ends, so a crashed holder needs no takeover;
 * the pid in the file is only for the message of a refused second one. Released (the file closed,
 * never removed: removing it would let a third open a new file beside the held one) when the scope
 * closes.
 */
export const lockState = (root: string, pid: number) =>
  Effect.gen(function* () {
    const file = join(root, 'serve.lock')

    const failed = (cause: unknown) =>
      new StateLockFailed({ root, message: cause instanceof Error ? cause.message : String(cause) })

    const fd = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          mkdirSync(root, { recursive: true, mode: 0o700 })

          // `a+`: created when missing, never emptied before the lock is held.
          return openSync(file, 'a+', 0o600)
        },
        catch: failed
      }),
      opened => Effect.sync(() => closeSync(opened))
    )

    if (!keepFromChildren(fd)) {
      return yield* new StateLockFailed({ root, message: 'serve.lock could not be close-on-exec' })
    }

    if (!flock(fd)) {
      const holder = yield* holderOf(file)

      return yield* Option.match(holder, {
        onNone: () => new StateLocked({ root }),
        onSome: other => new StateLocked({ root, pid: other })
      })
    }

    yield* Effect.try({
      try: () => {
        ftruncateSync(fd, 0)
        writeSync(fd, `${pid}\n`)
      },
      catch: failed
    })
  })

/**
 * The live store in `root`, opened only under the state lock (`lockState`), held as long as the
 * layer: the one process that writes `merge-queue`'s state is the service.
 */
export const lockedFileStoreLayer = (root: string, pid: number) =>
  fileStoreLayer(root).pipe(Layer.provide(Layer.effectDiscard(lockState(root, pid))))
