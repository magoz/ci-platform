import { Effect, Layer, Option, Ref } from 'effect'
import type { Schema } from 'effect'
import { BoxFiles } from '../files.ts'
import type {
  BoxFilesOperations,
  HostReading,
  KeptAnswer,
  MinterQueueTexts,
  MinterState
} from '../files.ts'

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

/** The box's files in memory: no minter, no answers, no tm.sh folder until set; a quiet host. */
export const fakeBoxFiles = Effect.gen(function* () {
  const minter = yield* Ref.make<MinterState | undefined>(undefined)
  const answers = yield* Ref.make<ReadonlyMap<string, KeptAnswer>>(new Map())
  const statuses = yield* Ref.make<ReadonlyArray<string> | undefined>(undefined)
  const commands = yield* Ref.make<ReadonlyMap<number, string>>(new Map())

  const queue = yield* Ref.make<MinterQueueTexts>({
    queue: Option.none(),
    checked: Option.none(),
    listener: Option.none()
  })

  const operations: BoxFilesOperations = {
    minter: Effect.map(Ref.get(minter), Option.fromUndefinedOr),
    answer: path => Effect.map(Ref.get(answers), map => Option.fromUndefinedOr(map.get(path))),
    gateStatuses: Effect.map(Ref.get(statuses), Option.fromUndefinedOr),
    queue: Ref.get(queue),
    command: pid => Effect.map(Ref.get(commands), map => Option.fromUndefinedOr(map.get(pid))),
    host: Effect.succeed(quietHost)
  }

  return {
    layer: Layer.succeed(BoxFiles)(operations),
    /** The minter's state (none: no minter here). */
    setMinter: (state: MinterState | undefined) => Ref.set(minter, state),
    /** The minter's kept answer to an API path (none: it never asked it), with its ETag. */
    setAnswer: (path: string, body: Schema.Json | undefined, etag?: string) =>
      Ref.update(answers, map =>
        withEntry(map, path, body === undefined ? undefined : { body, etag })
      ),
    /** tm.sh's status files (none: no folder). */
    setGateStatuses: (texts: ReadonlyArray<string> | undefined) => Ref.set(statuses, texts),
    /** The minter's queue.json and queue.checked, the listener's queue.json (none: not written). */
    setQueue: (texts: {
      readonly queue?: string
      readonly checked?: string
      readonly listener?: string
      readonly config?: string
    }) =>
      Ref.set(queue, {
        queue: Option.fromUndefinedOr(texts.queue),
        checked: Option.fromUndefinedOr(texts.checked),
        listener: Option.fromUndefinedOr(texts.listener),
        config: Option.fromUndefinedOr(texts.config)
      }),
    /** A running process's command line (none: gone). */
    setCommand: (pid: number, command: string | undefined) =>
      Ref.update(commands, map => withEntry(map, pid, command))
  }
})
