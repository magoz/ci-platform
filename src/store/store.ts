import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Random,
  Ref,
  Schema
} from 'effect'
import type { PlatformError } from 'effect'

/** A store operation failed: what, on which key, and why (never the stored value). */
export class StoreError extends Schema.TaggedError<StoreError>()('StoreError', {
  operation: Schema.String,
  key: Schema.String,
  message: Schema.String
}) {}

// A key is a relative path of lowercase segments (`entries/web/832`): no `..`, no leading `/`.
const keyPattern = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u

/** Whether `key` can name a document (`entries/web/832`). */
export const isStoreKey = (key: string) => keyPattern.test(key) && !key.split('/').includes('..')

export type StoreOperations = {
  /** Replaces the document at `key` with `value`, encoded by `schema`, atomically. */
  readonly write: <S extends Schema.Codec<unknown, unknown>>(
    key: string,
    schema: S,
    value: S['Type']
  ) => Effect.Effect<void, StoreError>
  /** The document at `key`, decoded by `schema`; none when there is none. */
  readonly read: <S extends Schema.Codec<unknown, unknown>>(
    key: string,
    schema: S
  ) => Effect.Effect<Option.Option<S['Type']>, StoreError>
  /** The keys of the documents directly in `folder`, sorted. */
  readonly list: (folder: string) => Effect.Effect<ReadonlyArray<string>, StoreError>
  /** Removes the document at `key` and its log; nothing there is no failure. */
  readonly remove: (key: string) => Effect.Effect<void, StoreError>
  /** Appends `line` to the log beside the document at `key`. */
  readonly append: (key: string, line: string) => Effect.Effect<void, StoreError>
  /** The log beside the document at `key`, a line each; none yet is empty. */
  readonly lines: (key: string) => Effect.Effect<ReadonlyArray<string>, StoreError>
}

/**
 * `merge-queue`'s own state, which a restart resumes from: JSON documents by key (one file each,
 * replaced atomically: written beside it, then renamed in) and an append-only log beside each.
 * Live, a folder of its own (`~/.local/state/merge-queue`, 0700, files 0600); in tests, memory.
 */
export class Store extends Context.Service<Store, StoreOperations>()('@merge-queue/Store') {}

const fail = (operation: string, key: string) => (message: string) =>
  new StoreError({ operation, key, message })

const checkKey = (operation: string, key: string) =>
  isStoreKey(key) ? Effect.void : Effect.fail(fail(operation, key)('not a store key'))

const encodeWith = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  key: string,
  value: S['Type']
) =>
  Schema.encodeUnknownEffect(Schema.fromJsonString(schema))(value).pipe(
    Effect.mapError(error => fail('write', key)(`not encodable: ${error.message}`))
  )

const decodeWith = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  key: string,
  text: string
) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(error => fail('read', key)(`unreadable document: ${error.message}`))
  )

/** A log's lines: each line written, an empty one included (the final newline ends the last). */
const splitLines = (text: string) => (text === '' ? [] : text.replace(/\n$/u, '').split('\n'))

const encoder = new TextEncoder()

// A platform failure that means "no such file", which a read answers as none.
const isNotFound = (error: PlatformError.PlatformError) =>
  Predicate.isTagged(error.reason, 'NotFound')

/**
 * The store in the folder `root`: made 0700 when missing and set 0700 when it was not, and any
 * temporary file a crash left mid-write removed (a write in flight belongs to this process, and
 * this process just started).
 */
export const makeFileStore = (root: string, access: 'exclusive' | 'shared' = 'exclusive') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const document = (key: string) => path.join(root, `${key}.json`)
    const log = (key: string) => path.join(root, `${key}.log`)

    const folderOf = (operation: string, key: string, file: string) =>
      fs
        .makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(error => fail(operation, key)(error.message)))

    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 })
      yield* fs.chmod(root, 0o700)

      // Independent runner clients publish separate documents. A sibling's temp may be live.
      if (access === 'shared') return

      const leftovers = (yield* fs.readDirectory(root, { recursive: true })).filter(name =>
        name.endsWith('.tmp')
      )

      yield* Effect.forEach(leftovers, name => fs.remove(path.join(root, name), { force: true }))
    }).pipe(Effect.mapError(error => fail('open', root)(error.message)))

    // Durable before it is visible: the new text is written to a temporary file and flushed to
    // disk, renamed over the document (atomic), and the folder flushed, so a crash leaves the old
    // document or the new one, whole.
    const replace = (file: string, text: string) =>
      Effect.gen(function* () {
        const temporary = `${file}.${yield* Random.nextIntBetween(0, 1_000_000_000)}.tmp`

        yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(temporary, { flag: 'w', mode: 0o600 })

            yield* handle.writeAll(encoder.encode(text))
            yield* handle.sync
          })
        )
        yield* fs.rename(temporary, file)
        yield* Effect.scoped(
          fs.open(path.dirname(file), { flag: 'r' }).pipe(Effect.flatMap(folder => folder.sync))
        )
      })

    const readText = (operation: string, key: string, file: string) =>
      fs.readFileString(file).pipe(
        Effect.asSome,
        Effect.catchIf(isNotFound, () => Effect.succeedNone),
        Effect.mapError(error => fail(operation, key)(error.message))
      )

    const operations: StoreOperations = {
      write: (key, schema, value) =>
        Effect.gen(function* () {
          yield* checkKey('write', key)

          const text = yield* encodeWith(schema, key, value)
          const file = document(key)

          yield* folderOf('write', key, file)
          yield* replace(file, `${text}\n`).pipe(
            Effect.mapError(error => fail('write', key)(error.message))
          )
        }),
      read: (key, schema) =>
        Effect.gen(function* () {
          yield* checkKey('read', key)

          const text = yield* readText('read', key, document(key))

          if (Option.isNone(text)) return Option.none()

          return Option.some(yield* decodeWith(schema, key, text.value))
        }),
      list: folder =>
        Effect.gen(function* () {
          yield* checkKey('list', folder)

          const names = yield* fs.readDirectory(path.join(root, folder)).pipe(
            Effect.catchIf(isNotFound, () => Effect.succeed([])),
            Effect.mapError(error => fail('list', folder)(error.message))
          )

          return names
            .filter(name => name.endsWith('.json'))
            .map(name => `${folder}/${name.slice(0, -'.json'.length)}`)
            .toSorted()
        }),
      remove: key =>
        checkKey('remove', key).pipe(
          Effect.andThen(
            Effect.all([
              fs.remove(document(key), { force: true }),
              fs.remove(log(key), { force: true })
            ]).pipe(Effect.mapError(error => fail('remove', key)(error.message)))
          ),
          Effect.asVoid
        ),
      append: (key, line) =>
        Effect.gen(function* () {
          yield* checkKey('append', key)

          const file = log(key)

          yield* folderOf('append', key, file)
          yield* fs
            .writeFileString(file, `${line.replaceAll('\n', ' ')}\n`, { flag: 'a', mode: 0o600 })
            .pipe(Effect.mapError(error => fail('append', key)(error.message)))
        }),
      lines: key =>
        checkKey('lines', key).pipe(
          Effect.andThen(readText('lines', key, log(key))),
          Effect.map(text => Option.match(text, { onNone: () => [], onSome: splitLines }))
        )
    }

    return operations
  })

/** The live store in `root`. */
export const fileStoreLayer = (root: string) => Layer.effect(Store)(makeFileStore(root))

export const spoolLayer = (root: string) => Layer.effect(Store)(makeFileStore(root, 'shared'))

/** A store in memory, encoding and decoding as the file store does, for tests. */
export const makeMemoryStore = Effect.gen(function* () {
  const documents = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
  const logs = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<string>>>(new Map())

  const operations: StoreOperations = {
    write: (key, schema, value) =>
      checkKey('write', key).pipe(
        Effect.andThen(encodeWith(schema, key, value)),
        Effect.flatMap(text => Ref.update(documents, map => new Map(map).set(key, text)))
      ),
    read: (key, schema) =>
      checkKey('read', key).pipe(
        Effect.andThen(Ref.get(documents)),
        Effect.flatMap(map => {
          const text = map.get(key)

          return text === undefined
            ? Effect.succeedNone
            : decodeWith(schema, key, text).pipe(Effect.asSome)
        })
      ),
    list: folder =>
      checkKey('list', folder).pipe(
        Effect.andThen(Ref.get(documents)),
        Effect.map(map =>
          [...map.keys()]
            .filter(
              key => key.startsWith(`${folder}/`) && !key.slice(folder.length + 1).includes('/')
            )
            .toSorted()
        )
      ),
    remove: key =>
      checkKey('remove', key).pipe(
        Effect.andThen(
          Ref.update(documents, map => {
            const next = new Map(map)

            next.delete(key)

            return next
          })
        ),
        Effect.andThen(
          Ref.update(logs, map => {
            const next = new Map(map)

            next.delete(key)

            return next
          })
        )
      ),
    append: (key, line) =>
      checkKey('append', key).pipe(
        Effect.andThen(
          Ref.update(logs, map =>
            new Map(map).set(key, [...(map.get(key) ?? []), line.replaceAll('\n', ' ')])
          )
        )
      ),
    lines: key =>
      checkKey('lines', key).pipe(
        Effect.andThen(Ref.get(logs)),
        Effect.map(map => map.get(key) ?? [])
      )
  }

  return operations
})

/** The memory store as a layer. */
export const StoreMemory = Layer.effect(Store)(makeMemoryStore)
