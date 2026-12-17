import { Clock, Effect, Layer, Option, Schema } from 'effect'
import type { Types, Redacted } from 'effect'
import {
  Headers,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse
} from 'effect/http'
import type { Health } from '../api/health.ts'
import { ApiError, ApiErrorReason, EntryLog, MergeBody, MoveBody } from '../api/merges.ts'
import { resolveRepo } from '../api/repo.ts'
import type { MoveTo } from '../api/merges.ts'
import { Status, StatusEntry, StatusQueue } from '../api/status.ts'
import type { GitHubStatus, TmEntry } from '../api/status.ts'
import { boxQueue, entriesView, gateFileOf, queueMerges } from '../box/queue.ts'
import { reviewDescription } from '../gate/request.ts'
import type { GateRequest } from '../gate/request.ts'
import { GitHubTransport } from '../github/transport.ts'
import type { GitHubUsage } from '../github/transport.ts'
import { RepoName } from '../github/types.ts'
import { isStoreKey } from '../store/store.ts'
import { BoxStatus } from '../box/summary.ts'
import { ParityReport } from '../gate/parity.ts'
import { MergeQueues, QueueMove, QueueRefused, unknownRepoDetail } from '../queue/queues.ts'
import type { QueueRefusalReason } from '../queue/queues.ts'
import { isToken } from '../service/token.ts'
import { viewEntry, viewQueues } from './status.ts'

/** What the routes report about the running process, and the repositories it keeps queues for. */
export type ServiceInfo = {
  readonly version: string
  /** Echoed by `GET /api/health`, when `merge-queue serve` was given one. */
  readonly nonce: string | undefined
  readonly repos: ReadonlyArray<RepoName>
  /** The port it listens on: the only `Host` it answers is this loopback address's. */
  readonly port: number
  /** The bearer token every POST must carry (`~/.config/merge-queue/token`). */
  readonly token: Redacted.Redacted<string>
}

/** A request refused before its handler: why, and its status. */
class RequestRefused extends Schema.TaggedError<RequestRefused>()('RequestRefused', {
  status: Schema.Int,
  reason: ApiErrorReason,
  detail: Schema.String
}) {}

/** Reads answer anyone on this machine; writes need the token. */
type Access = 'read' | 'write'

/**
 * The checks every request passes first: its `Host` is this service's loopback address (a page
 * in a browser that rebinds a name to 127.0.0.1 sends its own name: refused), and a write carries
 * the bearer token and a JSON body.
 */
const guard = (info: ServiceInfo, access: Access) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const header = (name: string) => Option.getOrElse(Headers.get(request.headers, name), () => '')
    const host = header('host')

    if (host !== `127.0.0.1:${info.port}` && host !== `localhost:${info.port}`) {
      return yield* new RequestRefused({
        status: 403,
        reason: 'FORBIDDEN_HOST',
        detail: [
          `Host ${host === '' ? '(none)' : host} is not 127.0.0.1:${info.port}: send requests to`,
          `http://127.0.0.1:${info.port}`
        ].join(' ')
      })
    }

    if (access === 'read') return

    const authorization = header('authorization')
    const given = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''

    if (!isToken(info.token, given)) {
      return yield* new RequestRefused({
        status: 401,
        reason: 'UNAUTHORIZED',
        detail: [
          'a POST needs the bearer token: send Authorization: Bearer',
          '<the token in ~/.config/merge-queue/token>'
        ].join(' ')
      })
    }

    if (!/^application\/json\s*(?:;|$)/iu.test(header('content-type'))) {
      return yield* new RequestRefused({
        status: 415,
        reason: 'UNSUPPORTED_MEDIA_TYPE',
        detail: 'a POST is JSON: send it with Content-Type: application/json'
      })
    }
  })

/** `GET /api/health`: the service answers, which build it is, and the nonce it was given. */
export const healthRoute = (info: ServiceInfo) => {
  const body: Health =
    info.nonce === undefined
      ? { ok: true, version: info.version }
      : { ok: true, version: info.version, nonce: info.nonce }

  return HttpRouter.add(
    'GET',
    '/api/health',
    answer(info, 'read', Effect.succeed(HttpServerResponse.jsonUnsafe(body)))
  )
}

const statusOf: Readonly<Record<QueueRefusalReason, number>> = {
  UNKNOWN_REPO: 404,
  NOT_FOUND: 404,
  ALREADY_QUEUED: 409,
  NOT_WAITING: 409,
  OTHER_LANE: 409,
  TOO_LATE: 409,
  ENDED: 409,
  NOT_DRY: 409
}

const refusal = (body: ApiError, status: number) =>
  HttpServerResponse.schemaJson(ApiError)(body, { status }).pipe(Effect.orDie)

/**
 * A handler's answer, after the guard (`access`), its failures answered too: a refusal with its
 * status, an unreadable body `400`, anything else `500` (named, never a value).
 */
function answer<E extends { readonly message: string }, R>(
  info: ServiceInfo,
  access: Access,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
) {
  return guard(info, access).pipe(
    Effect.andThen(handler),
    Effect.catch(error => {
      if (error instanceof RequestRefused) {
        return refusal({ error: error.reason, detail: error.detail }, error.status)
      }

      if (error instanceof QueueRefused) {
        return refusal({ error: error.reason, detail: error.detail }, statusOf[error.reason])
      }

      if (Schema.isSchemaError(error) || HttpServerError.isHttpServerError(error)) {
        return refusal({ error: 'BAD_REQUEST', detail: error.message }, 400)
      }

      return refusal({ error: 'INTERNAL', detail: error.message }, 500)
    })
  )
}

const unknownRepo = (name: string) =>
  new QueueRefused({ reason: 'UNKNOWN_REPO', detail: unknownRepoDetail(name) })

const repoOf = (name: string, repos: ReadonlyArray<RepoName>, create = false) =>
  Effect.gen(function* () {
    const state = yield* MergeQueues.use(queues => queues.state)
    const known = resolveRepo(name, [...new Set([...repos, ...state.queues.keys()])])

    if (Option.isSome(known)) return known.value

    const full = name.toLowerCase()

    if (create && full.length <= 140 && isStoreKey(full) && Schema.is(RepoName)(full)) return full

    return yield* unknownRepo(name)
  })

const badRequest = (detail: string) => refusal({ error: 'BAD_REQUEST', detail }, 400)

/** Entry `id` as the status shows it, its place included while it waits. */
const entryView = (id: string) =>
  Effect.gen(function* () {
    const queues = yield* MergeQueues
    const state = yield* queues.state
    const entry = state.entries.get(id)

    if (entry === undefined) {
      return yield* new QueueRefused({ reason: 'NOT_FOUND', detail: `no entry ${id}` })
    }

    const place =
      state.queues.get(entry.request.repo)?.waiting.findIndex(each => each.id === id) ?? -1

    return viewEntry(
      entry,
      place === -1 ? Option.none() : Option.some(place + 1),
      state.lastLines.get(id)
    )
  })

const idParam = HttpRouter.params.pipe(Effect.map(params => params.id ?? ''))

const moveOf = (to: MoveTo): QueueMove => {
  if (to === 'first') return QueueMove.cases.First.make({})

  if (to === 'urgent' || to === 'normal') return QueueMove.cases.Lane.make({ lane: to })

  return QueueMove.cases.After.make({ after: to.after })
}

/** `merge-queue`'s GitHub use, its optional fields left out when unknown. */
const githubStatus = (usage: GitHubUsage) => {
  const status: Types.Mutable<GitHubStatus> = { used: usage.used, budget: usage.budget }

  if (Option.isSome(usage.remaining)) status.remaining = usage.remaining.value

  if (Option.isSome(usage.blockedUntil)) status.blockedUntil = usage.blockedUntil.value

  return status
}

/**
 * tm.sh's entries after `merge-queue`'s in their repository's queue; those of a repository
 * `merge-queue` keeps no queue for in a queue of their own, never left out.
 */
const withTm = (
  queues: ReadonlyArray<{ readonly repo: string; readonly entries: ReadonlyArray<StatusEntry> }>,
  tm: ReadonlyArray<TmEntry>
): ReadonlyArray<StatusQueue> => {
  const known = new Set(queues.map(queue => queue.repo))
  const others = [...new Set(tm.map(entry => entry.repo))].filter(repo => !known.has(repo))

  return [
    ...queues.map(queue => ({
      repo: queue.repo,
      entries: [...queue.entries, ...tm.filter(entry => entry.repo === queue.repo)]
    })),
    ...others.map(repo => ({ repo, entries: tm.filter(entry => entry.repo === repo) }))
  ]
}

/**
 * `GET /api/status`: the queues (Panel's `MergeQueue`s, tm.sh's entries after `merge-queue`'s),
 * `merge-queue`'s GitHub use, and the box's CI where a runner is installed.
 */
export const statusRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'GET',
    '/api/status',
    answer(
      info,
      'read',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const transport = yield* GitHubTransport
        const boxStatus = yield* BoxStatus
        const state = yield* queues.state
        const usage = yield* transport.usage
        const now = yield* Clock.currentTimeMillis
        const tm = yield* boxStatus.tmEntries

        // A gate run's title is its pull request's, as `merge-queue`'s entry read it.
        const titles = [...state.entries.values()]

        const view = entriesView(state)

        const merges = queueMerges(view)

        // Each repository with a merge that has no run yet: its gate workflow at the base's tip.
        const gateFiles = new Map(
          merges
            .filter(merge => merge.state === 'waiting' || merge.state === 'preparing')
            .map(merge => [merge.repo, gateFileOf(view, merge.repo)] as const)
        )

        const box = yield* boxStatus.latest(
          (repo, pr) =>
            titles.find(entry => entry.request.repo === repo && entry.request.pr === pr)?.facts
              .title,
          [...gateFiles.values()]
        )

        const staged = yield* Effect.forEach(merges, merge => {
          const file = gateFiles.get(merge.repo)

          return file === undefined
            ? Effect.succeed(merge)
            : Effect.map(boxStatus.gateStages(file), stages => ({ ...merge, stages }))
        })

        const listener = yield* boxStatus.listenerQueue

        const status: Types.Mutable<Status> = {
          version: info.version,
          updatedAt: now,
          github: githubStatus(usage),
          queues: withTm(viewQueues(state, now), tm)
        }

        if (Option.isSome(box)) status.box = box.value

        const queue = boxQueue({
          listener,
          now,
          runs: Option.match(box, {
            onNone: () => [],
            onSome: found => [...found.running, ...found.waiting]
          }),
          merges: staged
        })

        if (Option.isSome(queue)) status.queue = queue.value

        return yield* HttpServerResponse.schemaJson(Status)(status)
      })
    )
  )

/** `POST /api/merges`: queues one merge; `201` with its entry. */
export const mergeRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'POST',
    '/api/merges',
    answer(
      info,
      'write',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const body = yield* HttpServerRequest.schemaBodyJson(MergeBody)
        const repo = yield* repoOf(body.repo, info.repos, true)

        if (Option.isNone(reviewDescription(body.review))) {
          return yield* badRequest(
            [
              'the review description is blank or holds a control character: send one line naming',
              'the reviewer and the verdict'
            ].join(' ')
          )
        }

        const request: GateRequest = {
          repo,
          pr: body.pr,
          head: body.head,
          review: body.review,
          dry: body.dry ?? false,
          ciChangesReviewed: body.ciChangesReviewed ?? false,
          watchDeploy: body.watchDeploy ?? false
        }

        const entry = yield* queues.enqueue(request, body.urgent === true ? 'urgent' : 'normal')

        return yield* HttpServerResponse.schemaJson(StatusEntry)(yield* entryView(entry.id), {
          status: 201
        })
      })
    )
  )

/** `GET /api/merges/<id>`: the entry as the status shows it. */
export const entryRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'GET',
    '/api/merges/:id',
    answer(
      info,
      'read',
      idParam.pipe(
        Effect.flatMap(entryView),
        Effect.flatMap(view => HttpServerResponse.schemaJson(StatusEntry)(view))
      )
    )
  )

/** `GET /api/merges/<id>/log`: the entry's log, a line each. */
export const logRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'GET',
    '/api/merges/:id/log',
    answer(
      info,
      'read',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const lines = yield* queues.log(yield* idParam)

        return yield* HttpServerResponse.schemaJson(EntryLog)({ lines })
      })
    )
  )

/** `POST /api/merges/<id>/cancel`: cancels the entry; answers it. */
export const cancelRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'POST',
    '/api/merges/:id/cancel',
    answer(
      info,
      'write',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const entry = yield* queues.cancel(yield* idParam)

        return yield* HttpServerResponse.schemaJson(StatusEntry)(yield* entryView(entry.id))
      })
    )
  )

/**
 * `POST /api/merges/<id>/parity`: a dry entry compared with tm.sh's gate of its pull request (the
 * run tm.sh's status file names, when it still has one); answers the report.
 */
export const parityRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'POST',
    '/api/merges/:id/parity',
    answer(
      info,
      'write',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const boxStatus = yield* BoxStatus
        const id = yield* idParam
        const state = yield* queues.state
        const entry = state.entries.get(id)
        const tm = yield* boxStatus.tmEntries

        const tmRun = Option.fromNullishOr(
          tm.find(each => each.repo === entry?.request.repo && each.pr === entry.request.pr)
            ?.gateRun
        )

        return yield* HttpServerResponse.schemaJson(ParityReport)(yield* queues.parity(id, tmRun))
      })
    )
  )

/** `POST /api/queues/move`: moves a waiting entry; answers its queue. */
export const moveRoute = (info: ServiceInfo) =>
  HttpRouter.add(
    'POST',
    '/api/queues/move',
    answer(
      info,
      'write',
      Effect.gen(function* () {
        const queues = yield* MergeQueues
        const body = yield* HttpServerRequest.schemaBodyJson(MoveBody)
        const repo = yield* repoOf(body.repo, info.repos)

        yield* queues.move(repo, body.pr, moveOf(body.to))

        const now = yield* Clock.currentTimeMillis
        const view = viewQueues(yield* queues.state, now).find(queue => queue.repo === repo)

        return yield* HttpServerResponse.schemaJson(StatusQueue)(view ?? { repo, entries: [] })
      })
    )
  )

/** Every route the service serves. */
export const routes = (info: ServiceInfo) =>
  Layer.mergeAll(
    healthRoute(info),
    statusRoute(info),
    mergeRoute(info),
    entryRoute(info),
    logRoute(info),
    cancelRoute(info),
    parityRoute(info),
    moveRoute(info)
  )
