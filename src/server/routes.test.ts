import { readFileSync } from 'node:fs'
import { Effect, Layer, Option, Redacted, Schema } from 'effect'
import { HttpRouter, HttpServer } from 'effect/http'
import { afterAll, describe, expect, it } from 'vitest'
import { Health } from '../api/health.ts'
import { ApiError } from '../api/merges.ts'
import { isQueueEntry, Status, StatusEntry, StatusQueue } from '../api/status.ts'
import { parseListenerQueue } from '../box/listener.ts'
import type { TmEntry } from '../api/status.ts'
import type { BoxSummary } from '../api/box.ts'
import { BoxStatus } from '../box/summary.ts'
import { emptyWorld, fakeGitHub } from '../github/testing/fake-github.ts'
import { GitHubTransport } from '../github/transport.ts'
import { RepoName } from '../github/types.ts'
import { mergeQueuesLayer, defaultKeepEnded } from '../queue/queues.ts'
import { fakeGates } from '../queue/testing/fake-gates.ts'
import { StoreMemory } from '../store/store.ts'
import { resolveRepo } from '../api/repo.ts'
import { routes } from './routes.ts'
import type { ServiceInfo } from './routes.ts'

const oo = RepoName.make('acme/web')

const repos = [oo, RepoName.make('acme/notes')]

// The queues over a store in memory and gates that never end (each request's entry stays put).
const queues = mergeQueuesLayer({ repos, keepEnded: defaultKeepEnded }).pipe(
  Layer.provide(
    Layer.mergeAll(StoreMemory, Layer.unwrap(fakeGates.pipe(Effect.map(gates => gates.layer))))
  )
)

const transport = Layer.succeed(GitHubTransport)({
  request: () => Effect.die('no GitHub in these tests'),
  usage: Effect.succeed({
    used: 12,
    budget: 1500,
    remaining: Option.some(4000),
    blockedUntil: Option.none()
  })
})

// GitHub, which no route reads here.
const github = Layer.unwrap(fakeGitHub(emptyWorld).pipe(Effect.map(fake => fake.layer)))

const tmEntry: TmEntry = {
  pr: 820,
  stage: 'gate',
  outcome: 'active',
  startedAt: 1,
  stageAt: 2,
  updatedAt: 3,
  dry: false,
  source: 'tm.sh',
  repo: 'acme/web',
  head: 'b'.repeat(40)
}

const boxSummary: BoxSummary = {
  at: 1,
  running: [],
  waiting: [],
  failed: false,
  box: { slots: { used: 1, cap: 16 } }
}

// web's gate workflow at main's tip, as the box status read it.
const gateStages = [
  { job: 'static', name: 'static' },
  { job: 'test', name: 'test', needs: ['static'] }
]

const boxStatus = Layer.succeed(BoxStatus)({
  gateStages: file =>
    Effect.succeed(
      file.repo === 'acme/web' &&
        file.path === '.github/workflows/verify.yml' &&
        file.ref === 'main'
        ? gateStages
        : undefined
    ),
  summary: () => Effect.succeedSome(boxSummary),
  latest: () => Effect.succeedSome(boxSummary),
  tmEntries: Effect.succeed([tmEntry, { ...tmEntry, pr: 9, repo: 'acme/elsewhere' }]),
  // The listener's queue (`src/box/testing/listener-queue.json`), written just now.
  listenerQueue: Effect.sync(() =>
    Option.map(
      parseListenerQueue(
        Option.some(
          readFileSync(new URL('../box/testing/listener-queue.json', import.meta.url), 'utf8')
        )
      ),
      found => ({ ...found, at: Math.floor(Date.now() / 1000) })
    )
  )
})

const handlerFor = (info: ServiceInfo) =>
  HttpRouter.toWebHandler(
    routes(info).pipe(
      Layer.provide(HttpServer.layerServices),
      // A handler's services come from what the app layer gives (`toWebHandler`'s rule).
      Layer.provideMerge(Layer.mergeAll(queues, transport, github, boxStatus))
    ),
    { disableLogger: true }
  )

const port = 8321

const token = 'f'.repeat(64)

const service = { repos, port, token: Redacted.make(token) }

const withNonce = handlerFor({ version: '1.2.3+abc', nonce: 'n-42', ...service })

const withoutNonce = handlerFor({ version: '1.2.3+dev', nonce: undefined, ...service })

afterAll(async () => {
  await withNonce.dispose()
  await withoutNonce.dispose()
})

const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  async (response: Response) =>
    Schema.decodeUnknownPromise(schema)(await response.json())

type Json = typeof Schema.Json.Type

/** What a client on this machine sends: the loopback `Host`; a POST's token and JSON type. */
const sent = {
  host: `127.0.0.1:${port}`,
  authorization: `Bearer ${token}`,
  'content-type': 'application/json'
}

/** A GET of `path`, or a POST of `body` to it, with `headers` over what a client sends. */
const call = (path: string, body?: Json, headers: Readonly<Record<string, string>> = {}) => {
  const init: RequestInit =
    body === undefined
      ? { method: 'GET', headers: { ...sent, ...headers } }
      : { method: 'POST', body: JSON.stringify(body), headers: { ...sent, ...headers } }

  return withNonce.handler(new Request(`http://127.0.0.1:${port}${path}`, init))
}

const head = 'a'.repeat(40)

const merge = (pr: number, extra: { readonly [key: string]: Json } = {}) =>
  call('/api/merges', { repo: 'web', pr, head, review: 'opus: passed', ...extra })

describe('routes', () => {
  it('answers GET /api/health with its version and the nonce it was given', async () => {
    const response = await call('/api/health')

    expect(response.status).toBe(200)
    expect(await decode(Health)(response)).toEqual({
      ok: true,
      version: '1.2.3+abc',
      nonce: 'n-42'
    })
  })

  it('answers without a nonce when it was given none', async () => {
    const response = await withoutNonce.handler(
      new Request(`http://127.0.0.1:${port}/api/health`, { headers: { host: `localhost:${port}` } })
    )

    expect(await response.json()).toEqual({ ok: true, version: '1.2.3+dev' })
  })

  it('answers an unknown path with 404', async () => {
    const response = await call('/nope')

    expect(response.status).toBe(404)
  })

  it('queues a merge (201), shows it in GET /api/status, and refuses it twice (409)', async () => {
    const created = await merge(11)

    expect(created.status).toBe(201)

    const entry = await decode(StatusEntry)(created)

    expect(entry).toMatchObject({
      pr: 11,
      repo: 'acme/web',
      source: 'merge-queue',
      head,
      outcome: 'active'
    })

    const status = await decode(Status)(await call('/api/status'))

    expect(status.version).toBe('1.2.3+abc')
    expect(status.github).toEqual({ used: 12, budget: 1500, remaining: 4000 })
    expect(status.queues.map(queue => queue.repo)).toEqual([
      'acme/web',
      'acme/notes',
      'acme/elsewhere'
    ])
    expect(status.queues[0]?.entries.filter(isQueueEntry).map(each => each.id)).toContain(entry.id)
    // tm.sh's entries follow merge-queue's in their repository's queue; the box's CI is there too.
    expect(status.queues[0]?.entries.at(-1)).toMatchObject({ source: 'tm.sh', pr: 820 })
    expect(status.queues[1]?.entries.some(each => each.source === 'tm.sh')).toBe(false)
    expect(status.box?.box.slots).toEqual({ used: 1, cap: 16 })
    // The one box queue: the listener's runs, admitted then waiting, this merge placed by its
    // class (a release run's, ahead of the other runs that wait).
    expect(status.queue?.listener?.state).toBe('running')
    expect(
      status.queue?.items.map(item => (item.kind === 'run' ? item.id : `#${item.pr}`))
    ).toEqual([48_500_000_001, 48_500_000_003, '#11', 48_500_000_002, 48_500_000_004])
    // A merge with no run yet: what its gate will run (web's verify.yml at main's tip).
    expect(status.queue?.items[2]).toMatchObject({ kind: 'merge', pr: 11, stages: gateStages })
    // A tm.sh entry of a repository merge-queue keeps no queue for has a queue of its own.
    expect(status.queues.at(-1)).toMatchObject({ repo: 'acme/elsewhere', entries: [{ pr: 9 }] })

    const again = await merge(11, { urgent: true })

    expect(again.status).toBe(409)
    expect(await decode(ApiError)(again)).toMatchObject({ error: 'ALREADY_QUEUED' })

    const read = await decode(StatusEntry)(await call(`/api/merges/${entry.id}`))

    expect(read.id).toBe(entry.id)

    const log = await (await call(`/api/merges/${entry.id}/log`)).json()

    expect(log).toMatchObject({ lines: [expect.stringMatching(/queued #11/u)] })
  })

  it('starts a queue by full name, then resolves its short name', async () => {
    const accepted = await merge(14, { repo: 'Example/widget' })
    const short = await merge(15, { repo: 'widget' })
    const invalid = await merge(16, { repo: '../unsafe' })

    expect([accepted.status, short.status, invalid.status]).toEqual([201, 201, 404])
  })

  it('refuses an unreadable body or a blank review (400), an unknown repo (404)', async () => {
    const unreadable = await call('/api/merges', { repo: 'web', pr: 'twelve' })
    const blank = await merge(12, { review: '  ' })
    const unknown = await call('/api/merges', { repo: 'nope', pr: 12, head, review: 'ok' })

    expect([unreadable.status, blank.status, unknown.status]).toEqual([400, 400, 404])
    expect(await decode(ApiError)(unknown)).toMatchObject({ error: 'UNKNOWN_REPO' })
  })

  it('cancels a waiting entry, moves another, and answers a missing one with 404', async () => {
    // #21 gates (the gates never end) once the queue starts it; #22 and #23 wait behind it.
    await merge(21, { repo: 'notes' })

    const waiting = await decode(StatusEntry)(await merge(22, { repo: 'notes' }))

    await merge(23, { repo: 'notes' })

    const moved = await call('/api/queues/move', { repo: 'notes', pr: 23, to: 'first' })
    const queue = await decode(StatusQueue)(moved)

    const order = queue.entries
      .filter(isQueueEntry)
      .filter(each => each.state === 'waiting')
      .map(each => each.pr)

    expect(order[0]).toBe(23)
    expect(order.indexOf(22)).toBeGreaterThan(0)

    const cancelled = await decode(StatusEntry)(await call(`/api/merges/${waiting.id}/cancel`, {}))

    expect(cancelled).toMatchObject({ state: 'cancelled', outcome: 'stopped' })

    const gone = await call('/api/merges/nope/cancel', {})

    expect(gone.status).toBe(404)
  })
})

describe('the guard', () => {
  it('refuses any Host but its own loopback address, on every route (DNS rebinding)', async () => {
    for (const host of ['evil.example:8321', '127.0.0.1:9999', 'localhost', '']) {
      const read = await call('/api/status', undefined, { host })
      const health = await call('/api/health', undefined, { host })

      expect([read.status, health.status]).toEqual([403, 403])
      expect(await decode(ApiError)(read)).toMatchObject({ error: 'FORBIDDEN_HOST' })
    }
  })

  it('refuses a POST without the bearer token, or with another', async () => {
    const body = { repo: 'web', pr: 41, head, review: 'opus: passed' }
    const none = await call('/api/merges', body, { authorization: '' })
    const other = await call('/api/merges', body, { authorization: `Bearer ${'0'.repeat(64)}` })
    const basic = await call('/api/merges', body, { authorization: `Basic ${token}` })

    expect([none.status, other.status, basic.status]).toEqual([401, 401, 401])
    expect(await decode(ApiError)(none)).toMatchObject({ error: 'UNAUTHORIZED' })

    const cancel = await call('/api/merges/x/cancel', {}, { authorization: '' })

    const move = await call(
      '/api/queues/move',
      { repo: 'web', pr: 1, to: 'first' },
      {
        authorization: ''
      }
    )

    expect([cancel.status, move.status]).toEqual([401, 401])
  })

  it('refuses a POST that is not JSON', async () => {
    const plain = await call(
      '/api/merges',
      { repo: 'web', pr: 42, head, review: 'ok' },
      {
        'content-type': 'text/plain'
      }
    )

    expect(plain.status).toBe(415)
    expect(await decode(ApiError)(plain)).toMatchObject({ error: 'UNSUPPORTED_MEDIA_TYPE' })
  })

  it('refuses a move of pull request 0 as unreadable', async () => {
    const zero = await call('/api/queues/move', { repo: 'web', pr: 0, to: 'first' })

    expect(zero.status).toBe(400)
  })
})

describe('resolveRepo', () => {
  it('takes a name or owner/name of a known repository, in any case', () => {
    expect(resolveRepo('web', repos)).toEqual(Option.some('acme/web'))
    expect(resolveRepo('Acme/Notes', repos)).toEqual(Option.some('acme/notes'))
    expect(resolveRepo('app', repos)).toEqual(Option.none())
    // A name two repositories share is refused, not guessed.
    expect(resolveRepo('tools', ['acme/tools', 'other/tools'])).toEqual(Option.none())
    expect(resolveRepo('other/TOOLS', ['acme/tools', 'other/tools'])).toEqual(
      Option.some('other/tools')
    )
  })
})
