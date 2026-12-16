import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Effect, Layer, Option, Schema } from 'effect'
import { fileStoreLayer, isStoreKey, Store, StoreError, StoreMemory } from './store.ts'

const Entry = Schema.Struct({ pr: Schema.Int, stage: Schema.Literals(['waiting', 'gate']) })

const root = mkdtempSync(join(tmpdir(), 'merge-queue-store-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

const stores = [
  ['file', fileStoreLayer(join(root, 'state')).pipe(Layer.provide(BunServices.layer))],
  ['memory', StoreMemory]
] as const

describe('isStoreKey', () => {
  it('takes lowercase relative paths, never `..`, a leading slash or an empty segment', () => {
    expect(['entries/web/832', 'etags', 'a.b_c-d/e'].map(isStoreKey)).toEqual([true, true, true])
    expect(['../x', '/abs', 'a//b', 'a/../b', 'Upper', ''].map(isStoreKey)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false
    ])
  })
})

describe.each(stores)('Store (%s)', (name, layer) => {
  it.live('writes, reads back, lists a folder sorted, and removes', () =>
    Effect.gen(function* () {
      const store = yield* Store

      yield* store.write(`${name}/entries/b`, Entry, { pr: 2, stage: 'gate' })
      yield* store.write(`${name}/entries/a`, Entry, { pr: 1, stage: 'waiting' })
      yield* store.write(`${name}/entries/a`, Entry, { pr: 1, stage: 'gate' })
      yield* store.write(`${name}/entries/deeper/c`, Entry, { pr: 3, stage: 'gate' })

      expect(yield* store.read(`${name}/entries/a`, Entry)).toEqual(
        Option.some({ pr: 1, stage: 'gate' })
      )
      expect(yield* store.read(`${name}/entries/none`, Entry)).toEqual(Option.none())
      expect(yield* store.list(`${name}/entries`)).toEqual([
        `${name}/entries/a`,
        `${name}/entries/b`
      ])
      expect(yield* store.list(`${name}/nothing`)).toEqual([])

      yield* store.remove(`${name}/entries/a`)
      yield* store.remove(`${name}/entries/a`)

      expect(yield* store.list(`${name}/entries`)).toEqual([`${name}/entries/b`])
    }).pipe(Effect.provide(layer))
  )

  it.live('appends log lines, one a line even when a line holds a newline, empty ones kept', () =>
    Effect.gen(function* () {
      const store = yield* Store

      expect(yield* store.lines(`${name}/log`)).toEqual([])

      yield* store.append(`${name}/log`, 'first')
      yield* store.append(`${name}/log`, '')
      yield* store.append(`${name}/log`, 'second\nhalf')

      expect(yield* store.lines(`${name}/log`)).toEqual(['first', '', 'second half'])
    }).pipe(Effect.provide(layer))
  )

  it.live('refuses a bad key and a value its schema cannot encode, typed', () =>
    Effect.gen(function* () {
      const store = yield* Store

      const refused = yield* Effect.flip(store.read('../escape', Entry))

      expect(refused).toBeInstanceOf(StoreError)
      expect(refused).toMatchObject({ operation: 'read', message: 'not a store key' })

      // An `Int` the value is not: encoding checks it as reading would.
      const failure = yield* Effect.flip(
        store.write(`${name}/bad`, Schema.Struct({ n: Schema.Int }), { n: 1.5 })
      )

      expect(failure).toBeInstanceOf(StoreError)
      expect(failure).toMatchObject({ operation: 'write' })
    }).pipe(Effect.provide(layer))
  )
})

describe('the file store', () => {
  it.live('opens 0700 over a folder that was not, and removes what a crash left mid-write', () =>
    Effect.gen(function* () {
      const folder = join(root, 'crashed')

      // As a crash left it, before the store opens it.
      mkdirSync(join(folder, 'entries'), { recursive: true, mode: 0o755 })
      chmodSync(folder, 0o755)
      writeFileSync(join(folder, 'entries', 'x.json.123.tmp'), '{"pr":')
      writeFileSync(join(folder, 'entries', 'x.json'), '{"pr":1,"stage":"gate"}\n')

      yield* Effect.gen(function* () {
        const store = yield* Store

        expect(statSync(folder).mode & 0o777).toBe(0o700)
        expect(readdirSync(join(folder, 'entries'))).toEqual(['x.json'])
        expect(yield* store.read('entries/x', Entry)).toEqual(Option.some({ pr: 1, stage: 'gate' }))
      }).pipe(Effect.provide(fileStoreLayer(folder).pipe(Layer.provide(BunServices.layer))))
    })
  )

  const layer = fileStoreLayer(join(root, 'private')).pipe(Layer.provide(BunServices.layer))

  it.live('keeps its folder 0700 and its files 0600, and leaves no temporary file', () =>
    Effect.gen(function* () {
      const store = yield* Store

      yield* store.write('entries/x', Entry, { pr: 9, stage: 'gate' })
      yield* store.append('entries/x', 'line')

      expect(statSync(join(root, 'private')).mode & 0o777).toBe(0o700)
      expect(statSync(join(root, 'private', 'entries', 'x.json')).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, 'private', 'entries', 'x.log')).mode & 0o777).toBe(0o600)
      expect(readdirSync(join(root, 'private', 'entries')).toSorted()).toEqual(['x.json', 'x.log'])
    }).pipe(Effect.provide(layer))
  )

  it.live('fails typed on a document its schema cannot read (a hand edit, an old shape)', () =>
    Effect.gen(function* () {
      const store = yield* Store

      writeFileSync(join(root, 'private', 'entries', 'old.json'), '{"pr":"nine"}\n')

      const refused = yield* Effect.flip(store.read('entries/old', Entry))

      expect(refused).toBeInstanceOf(StoreError)
      expect(refused).toMatchObject({ operation: 'read', key: 'entries/old' })
    }).pipe(Effect.provide(layer))
  )
})
