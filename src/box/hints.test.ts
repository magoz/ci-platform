import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { Context, Duration, Effect, Exit, Layer, Schedule, Scope } from 'effect'
import { failed } from '../gate/model.ts'
import type { GateRequest } from '../gate/request.ts'
import { RepoName, Sha } from '../github/types.ts'
import { EntryState } from '../queue/entry.ts'
import type { Entry } from '../queue/entry.ts'
import { mergeQueuesLayer, MergeQueues } from '../queue/queues.ts'
import type { QueuesState } from '../queue/queues.ts'
import { fakeGates } from '../queue/testing/fake-gates.ts'
import { makeMemoryStore, Store } from '../store/store.ts'
import { BoxHints, boxHintsLayer, hintFor, hintsFile, ownHints } from './hints.ts'

const root = mkdtempSync(join(tmpdir(), 'merge-queue-hints-'))

afterAll(() => rmSync(root, { recursive: true, force: true }))

const oo = RepoName.make('acme/web')

const request = (pr: number, overrides: Partial<GateRequest> = {}): GateRequest => ({
  repo: oo,
  pr,
  head: Sha.make('a'.repeat(40)),
  review: 'opus: passed',
  dry: false,
  ciChangesReviewed: false,
  watchDeploy: false,
  ...overrides
})

describe('ownHints', () => {
  const entry = (pr: number, overrides: Partial<Entry> = {}): Entry => ({
    id: `web-${pr}`,
    request: request(pr),
    lane: 'urgent',
    boxPriority: null,
    enqueuedAt: 1,
    stage: 'gate',
    stageAt: 2,
    updatedAt: 3,
    facts: { gateRun: 100 + pr, dispatchedAt: 1_796_760_000_000 },
    state: EntryState.cases.Running.make({ startedAt: 1 }),
    deploy: null,
    ...overrides
  })

  it('hints each gate run six hours from its dispatch: release, or urgent (branch, run)', () => {
    const dispatchedAt = 1_796_760_000_000

    const entries = [
      entry(1),
      entry(9, { facts: { mode: 'shared', dispatchedAt, gateRun: 109 } }),
      entry(6, { facts: { dispatchedAt } }),
      entry(7, { facts: { dispatchedAt, dispatchRefused: true } }),
      entry(2, { lane: 'normal' }),
      // A normal merge whose run's id is not known yet: nothing to name (a release hint is by run).
      entry(8, { lane: 'normal', facts: { dispatchedAt } }),
      entry(3, { request: request(3, { dry: true }) }),
      entry(4, { facts: {} }),
      entry(5, {
        state: EntryState.cases.Ended.make({
          endedAt: 9,
          outcome: failed.make({ stage: 'gate', detail: 'x' })
        })
      })
    ]

    const state: QueuesState = {
      queues: new Map(),
      entries: new Map(entries.map(each => [each.id, each])),
      lastLines: new Map()
    }

    expect(ownHints(state, 0)).toEqual([
      {
        repo: 'acme/web',
        run: 101,
        class: 'urgent',
        until: 1_796_760_000 + hintFor,
        by: 'merge-queue',
        entry: 'web-1'
      },
      {
        repo: 'acme/web',
        branch: 'gate/pr-6',
        class: 'urgent',
        until: 1_796_760_000 + hintFor,
        by: 'merge-queue',
        entry: 'web-6'
      },
      // Every gate run: the minter reads it on its own when GitHub's lists leave it out.
      {
        repo: 'acme/web',
        run: 102,
        class: 'release',
        until: 1_796_760_000 + hintFor,
        by: 'merge-queue',
        entry: 'web-2'
      }
    ])
  })
})

/** The hints file's entries now (none: no file). */
const fileEntries = (file: string) => {
  try {
    const parsed: { readonly version: number; readonly entries: ReadonlyArray<unknown> } =
      JSON.parse(readFileSync(file, 'utf8'))

    return parsed.entries
  } catch {
    return undefined
  }
}

/** Waits (five seconds at most) until the hints file holds what `holds` says. */
const untilFile = (file: string, holds: (entries: ReadonlyArray<unknown>) => boolean) =>
  Effect.sync(() => fileEntries(file)).pipe(
    Effect.repeat({
      until: entries => entries !== undefined && holds(entries),
      schedule: Schedule.spaced(Duration.millis(5))
    }),
    Effect.timeout(Duration.seconds(5))
  )

/** The queues and the hints over `file`, built in `scope` (closing it stops them, as a restart). */
const start = (file: string, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const store = yield* makeMemoryStore
    const gates = yield* fakeGates

    const queues = mergeQueuesLayer({ repos: [oo], keepEnded: Duration.days(1) }).pipe(
      Layer.provide(Layer.mergeAll(Layer.succeed(Store)(store), gates.layer))
    )

    const built = yield* Layer.build(
      Layer.mergeAll(queues, boxHintsLayer(file).pipe(Layer.provide(queues))).pipe(
        Layer.provide(BunServices.layer)
      )
    ).pipe(Scope.provide(scope))

    return { gates, queues: Context.get(built, MergeQueues), hints: Context.get(built, BoxHints) }
  })

describe('boxHintsLayer', () => {
  it.live('follows an urgent merge: its gate run hinted once dispatched, unhinted at its end', () =>
    Effect.gen(function* () {
      const file = hintsFile(join(root, 'own'))
      const { gates, queues } = yield* start(file, yield* Effect.scope)

      // Written at start, empty: the minter reads a file with no hint.
      yield* untilFile(file, entries => entries.length === 0)

      yield* queues.enqueue(request(7), 'urgent')
      yield* queues.enqueue(request(8), 'normal')

      const started = yield* gates.nextStarted

      // Dispatched, its run's id not known yet: every run on its gate branch.
      yield* started.journal.record({ dispatchedAt: Date.now() })

      const byBranch = yield* untilFile(file, entries => entries.length === 1)

      expect(byBranch).toMatchObject([{ branch: 'gate/pr-7', by: 'merge-queue' }])

      yield* started.journal.record({ gateRun: 4242 })

      const hinted = yield* untilFile(file, entries =>
        JSON.stringify(entries).includes('"run":4242')
      )

      expect(hinted).toMatchObject([
        {
          repo: 'acme/web',
          run: 4242,
          class: 'urgent',
          by: 'merge-queue',
          entry: expect.stringMatching(/^web-7-/u)
        }
      ])

      // Whole, never half: no temporary file left beside it; acme's alone.
      expect(readdirSync(join(root, 'own')).filter(name => name.endsWith('.tmp'))).toEqual([])
      expect(statSync(file).mode & 0o777).toBe(0o600)

      yield* gates.finish(7, failed.make({ stage: 'gate', detail: 'red' }))

      yield* untilFile(file, entries => entries.length === 0)
    })
  )

  it.live('keeps a hand hint across a restart, until cleared; a normal merge’s run, release', () =>
    Effect.gen(function* () {
      const file = hintsFile(join(root, 'hand'))
      const first = yield* Scope.make()
      const before = yield* start(file, first)

      const answer = yield* before.hints.urgent(oo, 555, 1)

      expect(answer).toMatchObject({
        hints: [{ repo: 'acme/web', run: 555, by: 'hand' }],
        written: true
      })
      yield* untilFile(file, entries => entries.length === 1)
      yield* Scope.close(first, Exit.void)

      // A restart reads it back.
      const after = yield* start(file, yield* Effect.scope)

      expect((yield* after.hints.current).hints).toMatchObject([{ run: 555, by: 'hand' }])

      yield* after.queues.enqueue(request(9), 'normal')

      const started = yield* after.gates.nextStarted

      yield* started.journal.record({ gateRun: 4343, dispatchedAt: Date.now() })

      // The hand hint cleared; the normal merge's gate run stays hinted, release.
      expect(yield* after.hints.clear(oo, 555)).toMatchObject({
        hints: [{ run: 4343, class: 'release', by: 'merge-queue' }],
        written: true
      })
      yield* untilFile(file, entries => JSON.stringify(entries).includes('"run":4343'))
      yield* untilFile(file, entries => entries.length === 1)
    })
  )

  it.live('drops an expired hint from the file while the queues are quiet', () =>
    Effect.gen(function* () {
      const file = hintsFile(join(root, 'expiry'))
      const { gates, queues } = yield* start(file, yield* Effect.scope)

      yield* queues.enqueue(request(11), 'urgent')

      const started = yield* gates.nextStarted

      // Dispatched six hours ago, all but two seconds: the hint expires with nothing else changing.
      yield* started.journal.record({
        gateRun: 4444,
        dispatchedAt: Date.now() - hintFor * 1000 + 2000
      })

      yield* untilFile(file, entries => entries.length === 1)
      yield* untilFile(file, entries => entries.length === 0)
    })
  )

  it.live('reads hand hints back entry by entry, and removes temporary files left behind', () =>
    Effect.gen(function* () {
      const folder = join(root, 'read-back')
      const file = hintsFile(folder)
      const until = Math.floor(Date.now() / 1000) + 3600
      const hand = { repo: 'acme/web', run: 556, class: 'urgent', until, by: 'hand' }

      mkdirSync(folder, { recursive: true })
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          entries: [
            hand,
            { repo: 'acme/web', run: 'not a number', class: 'urgent', until, by: 'hand' },
            { repo: 'acme/web', run: 557, class: 'urgent', until, by: 'merge-queue' },
            { ...hand, run: 558, until: until - 7200 }
          ]
        })
      )
      writeFileSync(`${file}.12345.tmp`, '{"version": 1, "ent')

      const { hints } = yield* start(file, yield* Effect.scope)

      // The bad entry dropped, its own (no such merge here) and the expired one gone: 556 kept.
      expect((yield* hints.current).hints).toEqual([hand])
      expect(readdirSync(folder)).toEqual(['box-hints.json'])
    })
  )

  it.live('answers that the file was not written when it cannot be: never fatal', () =>
    Effect.gen(function* () {
      // Its folder is a file: no write can succeed.
      const blocker = join(root, 'blocker')

      writeFileSync(blocker, '')

      const { hints } = yield* start(hintsFile(blocker), yield* Effect.scope)

      expect(yield* hints.urgent(oo, 559, 1)).toMatchObject({
        hints: [{ run: 559 }],
        written: false
      })
    })
  )
})
