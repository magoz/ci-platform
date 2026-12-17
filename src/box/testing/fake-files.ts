import { Effect, Layer, Option, Ref } from 'effect'
import { BoxFiles } from '../files.ts'
import type { BoxFilesOperations, HostReading } from '../files.ts'

/** A quiet host: no pressure, 8 GiB of swap, none used. */
export const quietHost: HostReading = {
  cpu: { avg10: 0, avg60: 0, avg300: 0 },
  memory: { avg10: 0, avg60: 0, avg300: 0 },
  swap: { used: 0, total: 8 * 2 ** 30 }
}

const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V | undefined) => {
  const next = new Map(map)

  if (value === undefined) next.delete(key)
  else next.set(key, value)

  return next
}

/**
 * The box's files in memory: no config.env, no listener queue, no tm.sh folder until set; a quiet
 * host.
 */
export const fakeBoxFiles = Effect.gen(function* () {
  const config = yield* Ref.make<string | undefined>(undefined)
  const listener = yield* Ref.make<string | undefined>(undefined)
  const statuses = yield* Ref.make<ReadonlyArray<string> | undefined>(undefined)
  const commands = yield* Ref.make<ReadonlyMap<number, string>>(new Map())

  const operations: BoxFilesOperations = {
    config: Effect.map(Ref.get(config), Option.fromUndefinedOr),
    listener: Effect.map(Ref.get(listener), Option.fromUndefinedOr),
    gateStatuses: Effect.map(Ref.get(statuses), Option.fromUndefinedOr),
    command: pid => Effect.map(Ref.get(commands), map => Option.fromUndefinedOr(map.get(pid))),
    host: Effect.succeed(quietHost)
  }

  return {
    layer: Layer.succeed(BoxFiles)(operations),
    /** The runner's config.env (none: no runner here). */
    setConfig: (text: string | undefined) => Ref.set(config, text),
    /** The listener's queue.json (none: never written). */
    setListener: (text: string | undefined) => Ref.set(listener, text),
    /** tm.sh's status files (none: no folder). */
    setGateStatuses: (texts: ReadonlyArray<string> | undefined) => Ref.set(statuses, texts),
    /** A running process's command line (none: gone). */
    setCommand: (pid: number, command: string | undefined) =>
      Ref.update(commands, map => withEntry(map, pid, command))
  }
})
