import { createHash } from 'node:crypto'
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import type { CiPressure } from '../api/box.ts'

// The box's CI as files on this machine, read-only (moved from Panel's `ci-files` service): the
// minter's (box `ci-runner/bin/ci-runner-mint`) `config.env` and its runtime folder
// (`admitted.json`, `skipped.json`, `full-runs`, `api.log`, `backoff`, `etag/<key>.body`,
// `queue.json`, `queue.checked`), the listener's `queue.json` (its runtime folder), tm.sh's
// status files (`~/.cache/tm/pr-<N>.json`), a process's command line, and the host's pressure.
// Only these: never the spool, `github-auth` or any token.

/** The minter's state, as files. */
export type MinterState = {
  /** `config.env`'s text (`CI_REPOS`, `CI_SLOTS`, the caps and labels). */
  readonly config: string
  /** `admitted.json`: the runs admitted, `[{ repo, id }]`. */
  readonly admitted: string
  /** `skipped.json`: the runs skipped until they complete, the same shape. */
  readonly skipped: string
  /** `full-runs`: the full runs it admits now (the memory guard holds it at one). */
  readonly fullRuns: string | undefined
  /** When it last looked at GitHub, epoch ms (`api.log`'s last `poll`). */
  readonly polledAt: number | undefined
  /** Until when it holds off GitHub after a rate limit, epoch ms (`backoff`). */
  readonly backoffUntil: number | undefined
}

/**
 * The box queue files' texts: the minter's (`queue.json`, `queue.checked`), the listener's, and the
 * box's `config.env` (whether the minter has slots of its own).
 */
export type MinterQueueTexts = {
  /** `config.env` (`CI_SLOTS`, `CI_LISTENER_SLOTS`); none where it is not. */
  readonly config?: Option.Option<string> | undefined
  readonly queue: Option.Option<string>
  readonly checked: Option.Option<string>
  /** The scale-set listener's `queue.json` (version 2), none where it does not run. */
  readonly listener: Option.Option<string>
}

/** The minter's last answer to an API path, and the ETag GitHub sent with it. */
export type KeptAnswer = { readonly body: Schema.Json; readonly etag: string | undefined }

/** The host's pressure and swap, each absent when unreadable. */
export type HostReading = {
  readonly cpu: CiPressure | undefined
  readonly memory: CiPressure | undefined
  readonly swap: { readonly used: number; readonly total: number } | undefined
}

export type BoxFilesOperations = {
  /** The minter's state; none where it does not run (no config or admission state). */
  readonly minter: Effect.Effect<Option.Option<MinterState>>
  /** The minter's kept GitHub answer to an API path, as it asked it; none when it never did. */
  readonly answer: (path: string) => Effect.Effect<Option.Option<KeptAnswer>>
  /** tm.sh's status files' texts; none without its folder. */
  readonly gateStatuses: Effect.Effect<Option.Option<ReadonlyArray<string>>>
  /**
   * The minter's box queue (`queue.json`, written each poll) and its heartbeat (`queue.checked`,
   * each pass): their texts, each none when absent.
   */
  readonly queue: Effect.Effect<MinterQueueTexts>
  /** A process's command line, arguments space-joined; none when it is gone. */
  readonly command: (pid: number) => Effect.Effect<Option.Option<string>>
  readonly host: Effect.Effect<HostReading>
}

export class BoxFiles extends Context.Service<BoxFiles, BoxFilesOperations>()(
  '@merge-queue/BoxFiles'
) {}

/** Where the files are: each a setting of the service's config. */
export type BoxPaths = {
  /** The minter's install (`config.env`): `/opt/ci-runner`. */
  readonly minterDir: string
  /** The minter's runtime folder: `$XDG_RUNTIME_DIR/ci-runner`. */
  readonly minterRuntimeDir: string
  /** The scale-set listener's runtime folder: `$XDG_RUNTIME_DIR/box-listener`. */
  readonly listenerRuntimeDir: string
  /**
   * tm.sh's status folder (`~/.cache/tm`), read only while tm.sh gates: none since it was retired
   * (web switched to `merge-queue`, 2026-12-08), unless the config's `tmStatus` turns it back on.
   */
  readonly tmStatusDir: string | null
  /** `/proc`. */
  readonly proc: string
}

/** `api.log`'s lines are `<unix s> <status> <kind>`; a poll writes `<unix s> poll poll`. */
export const lastPoll = (log: string) => {
  const polls = log.split('\n').flatMap(line => {
    const seconds = /^(\d+) poll poll$/u.exec(line.trim())?.[1]

    return seconds === undefined ? [] : [Number(seconds) * 1000]
  })

  return polls.at(-1)
}

/** `backoff`: `<until, unix s> <delay s>`; its end in epoch ms. */
export const backoffEnd = (text: string) => {
  const until = Number(text.trim().split(/\s+/u)[0])

  return Number.isFinite(until) && until > 0 ? until * 1000 : undefined
}

/** The minter's cache key for an API path: its SHA-256, the first 32 hex digits. */
export const answerKey = (apiPath: string) =>
  createHash('sha256').update(apiPath).digest('hex').slice(0, 32)

const pressureWindow = (line: string | undefined): CiPressure | undefined => {
  if (line === undefined) return undefined

  const value = (key: string) => Number(new RegExp(`\\b${key}=([\\d.]+)`, 'u').exec(line)?.[1])
  const avg10 = value('avg10')
  const avg60 = value('avg60')
  const avg300 = value('avg300')

  return Number.isFinite(avg10) && Number.isFinite(avg60) && Number.isFinite(avg300)
    ? { avg10, avg60, avg300 }
    : undefined
}

/** `/proc/pressure/cpu` or `memory`: its `some` line's averages. */
export const parsePressure = (text: string) =>
  pressureWindow(text.split('\n').find(line => line.startsWith('some ')))

/** `/proc/meminfo`'s swap, in bytes; none without swap. */
export const parseSwap = (text: string) => {
  const kilobytes = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'mu').exec(text)?.[1])

  const total = kilobytes('SwapTotal') * 1024
  const free = kilobytes('SwapFree') * 1024

  return Number.isFinite(total) && Number.isFinite(free) && total > 0
    ? { used: total - free, total }
    : undefined
}

/** The ETag read before a body and after it, when both reads agree: else none (it changed). */
export const steadyEtag = (before: Option.Option<string>, after: Option.Option<string>) =>
  Option.filter(before, value => Option.contains(after, value))

/** Status files are `pr-<N>.json`; tm.sh writes a temporary name first, then renames. */
const isStatusFile = (name: string) => /^pr-\d+\.json$/u.test(name)

/** The end of `api.log` read for its last poll (a poll writes ~25 lines of ~25 bytes). */
const logTail = 16 * 1024

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** The files at `paths`, read with the platform's file system; any failure reads as absent. */
export const makeBoxFiles = (paths: BoxPaths) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const text = (file: string) =>
      fs.readFileString(file).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<string>())
      )

    const tail = (file: string, size: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fs.open(file, { flag: 'r' })
          const length = Number((yield* handle.stat).size)
          const start = Math.max(0, length - size)
          const read = yield* handle.readAlloc(length - start, { position: BigInt(start) })

          return Option.map(read, bytes => new TextDecoder().decode(bytes))
        })
      ).pipe(Effect.orElseSucceed(() => Option.none<string>()))

    const runtime = (name: string) => path.join(paths.minterRuntimeDir, name)

    const minter = Effect.gen(function* () {
      const config = yield* text(path.join(paths.minterDir, 'config.env'))
      const admitted = yield* text(runtime('admitted.json'))

      // Without its config or its state it does not run here.
      if (Option.isNone(config) || Option.isNone(admitted)) return Option.none<MinterState>()

      const log = yield* tail(runtime('api.log'), logTail)
      const backoff = yield* text(runtime('backoff'))

      return Option.some<MinterState>({
        config: config.value,
        admitted: admitted.value,
        skipped: Option.getOrElse(yield* text(runtime('skipped.json')), () => '[]'),
        fullRuns: Option.getOrUndefined(yield* text(runtime('full-runs'))),
        polledAt: Option.getOrUndefined(Option.flatMapNullishOr(log, lastPoll)),
        backoffUntil: Option.getOrUndefined(Option.flatMapNullishOr(backoff, backoffEnd))
      })
    })

    const answer = (apiPath: string) =>
      Effect.gen(function* () {
        const file = path.join(paths.minterRuntimeDir, 'etag', answerKey(apiPath))

        const etagNow = text(`${file}.etag`).pipe(
          Effect.map(found =>
            Option.map(found, value => value.trim()).pipe(Option.filter(value => value !== ''))
          )
        )

        // The minter replaces the body, then the ETag (each renamed in): the ETag read on both
        // sides of the body, the same both times, is the body's; else the body goes unseeded.
        const before = yield* etagNow
        const body = Option.flatMap(yield* text(`${file}.body`), decodeJson)
        const after = yield* etagNow

        if (Option.isNone(body)) return Option.none<KeptAnswer>()

        const etag = steadyEtag(before, after)

        return Option.some<KeptAnswer>({ body: body.value, etag: Option.getOrUndefined(etag) })
      })

    const gateStatuses = Effect.gen(function* () {
      const folder = paths.tmStatusDir

      if (folder === null) return Option.none<ReadonlyArray<string>>()

      const names = yield* fs.readDirectory(folder).pipe(Effect.option)

      if (Option.isNone(names)) return Option.none<ReadonlyArray<string>>()

      const texts = yield* Effect.forEach(
        names.value.filter(isStatusFile).toSorted(),
        name => text(path.join(folder, name)),
        { concurrency: 8 }
      )

      return Option.some(texts.flatMap(Option.toArray))
    })

    const command = (pid: number) =>
      Number.isInteger(pid) && pid > 0
        ? Effect.map(text(path.join(paths.proc, String(pid), 'cmdline')), cmdline =>
            Option.map(cmdline, found => found.split('\0').join(' ').trim()).pipe(
              Option.filter(found => found !== '')
            )
          )
        : Effect.succeedNone

    const host = Effect.gen(function* () {
      const cpu = yield* text(path.join(paths.proc, 'pressure', 'cpu'))
      const memory = yield* text(path.join(paths.proc, 'pressure', 'memory'))
      const meminfo = yield* text(path.join(paths.proc, 'meminfo'))

      return {
        cpu: Option.getOrUndefined(Option.flatMapNullishOr(cpu, parsePressure)),
        memory: Option.getOrUndefined(Option.flatMapNullishOr(memory, parsePressure)),
        swap: Option.getOrUndefined(Option.flatMapNullishOr(meminfo, parseSwap))
      } satisfies HostReading
    })

    const queue = Effect.gen(function* () {
      return {
        queue: yield* text(runtime('queue.json')),
        checked: yield* text(runtime('queue.checked')),
        listener: yield* text(path.join(paths.listenerRuntimeDir, 'queue.json')),
        config: yield* text(path.join(paths.minterDir, 'config.env'))
      } satisfies MinterQueueTexts
    })

    const operations: BoxFilesOperations = { minter, answer, gateStatuses, queue, command, host }

    return operations
  })

/** The box's files at `paths`. */
export const boxFilesLayer = (paths: BoxPaths) => Layer.effect(BoxFiles)(makeBoxFiles(paths))
