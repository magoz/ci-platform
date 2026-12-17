import { Context, Effect, FileSystem, Layer, Option, Path } from 'effect'
import type { CiPressure } from '../api/box.ts'

// The box's CI as files on this machine, read-only (moved from Panel's `ci-files` service): the
// runner's `config.env` (its install folder), the listener's `queue.json` (its runtime folder),
// tm.sh's status files (`~/.cache/tm/pr-<N>.json`), a process's command line, and the host's
// pressure. Only these: never the spool or any token.

/** The host's pressure and swap, each absent when unreadable. */
export type HostReading = {
  readonly cpu: CiPressure | undefined
  readonly memory: CiPressure | undefined
  readonly swap: { readonly used: number; readonly total: number } | undefined
}

export type BoxFilesOperations = {
  /** The runner's `config.env`; none where no runner is installed. */
  readonly config: Effect.Effect<Option.Option<string>>
  /** The listener's `queue.json` (version 2); none where it never ran. */
  readonly listener: Effect.Effect<Option.Option<string>>
  /** tm.sh's status files' texts; none without its folder. */
  readonly gateStatuses: Effect.Effect<Option.Option<ReadonlyArray<string>>>
  /** A process's command line, arguments space-joined; none when it is gone. */
  readonly command: (pid: number) => Effect.Effect<Option.Option<string>>
  readonly host: Effect.Effect<HostReading>
}

export class BoxFiles extends Context.Service<BoxFiles, BoxFilesOperations>()(
  '@merge-queue/BoxFiles'
) {}

/** Where the files are: each a setting of the service's config. */
export type BoxPaths = {
  /** The runner's install (`config.env`): `/opt/ci-runner`. */
  readonly runnerDir: string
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

/** Status files are `pr-<N>.json`; tm.sh writes a temporary name first, then renames. */
const isStatusFile = (name: string) => /^pr-\d+\.json$/u.test(name)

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

    const operations: BoxFilesOperations = {
      config: text(path.join(paths.runnerDir, 'config.env')),
      listener: text(path.join(paths.listenerRuntimeDir, 'queue.json')),
      gateStatuses,
      command,
      host
    }

    return operations
  })

/** The box's files at `paths`. */
export const boxFilesLayer = (paths: BoxPaths) => Layer.effect(BoxFiles)(makeBoxFiles(paths))
