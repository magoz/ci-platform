import { Context, Effect, Layer, Schema } from 'effect'
import type { Redacted } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { ApiError, ApiErrorReason, BoxHintsAnswer, EntryLog } from '../api/merges.ts'
import type { MergeBody, MoveBody, UrgentBody } from '../api/merges.ts'
import { Status, StatusEntry, StatusQueue } from '../api/status.ts'
import { ParityReport } from '../gate/parity.ts'

/** The service refused the request: its status and `{ error, detail }`. */
export class ServiceRefused extends Schema.TaggedError<ServiceRefused>()('ServiceRefused', {
  status: Schema.Int,
  reason: ApiErrorReason,
  detail: Schema.String
}) {
  override get message() {
    return `${this.reason}: ${this.detail}`
  }
}

/** The service did not answer, or answered what is not its API. */
export class ServiceUnreachable extends Schema.TaggedError<ServiceUnreachable>()(
  'ServiceUnreachable',
  {
    message: Schema.String
  }
) {}

export type ClientError = ServiceRefused | ServiceUnreachable

export type MergeQueueClientOperations = {
  readonly status: Effect.Effect<Status, ClientError>
  readonly merge: (body: MergeBody) => Effect.Effect<StatusEntry, ClientError>
  readonly entry: (id: string) => Effect.Effect<StatusEntry, ClientError>
  readonly log: (id: string) => Effect.Effect<ReadonlyArray<string>, ClientError>
  readonly cancel: (id: string) => Effect.Effect<StatusEntry, ClientError>
  readonly move: (body: MoveBody) => Effect.Effect<StatusQueue, ClientError>
  /** Hints a run urgent to the minter (or drops that hint). */
  readonly urgent: (body: UrgentBody) => Effect.Effect<BoxHintsAnswer, ClientError>
  readonly parity: (id: string) => Effect.Effect<ParityReport, ClientError>
}

/**
 * `merge-queue serve`'s API as the CLI calls it, on loopback: reads as anyone on the machine;
 * writes with the bearer token (`~/.config/merge-queue/token`, read when a write is made: a read
 * needs none).
 */
export class MergeQueueClient extends Context.Service<
  MergeQueueClient,
  MergeQueueClientOperations
>()('@merge-queue/MergeQueueClient') {}

export type ClientSettings = {
  readonly port: number
  /** The config file the port was read from, named when the service does not answer. */
  readonly configFile: string
  /** The token, read on a write's demand; its failure is the write's. */
  readonly token: Effect.Effect<Redacted.Redacted<string>, ClientError>
}

/** The client over `HttpClient` (the process entry gives the transport). */
export const makeMergeQueueClient = (settings: ClientSettings) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const base = `http://127.0.0.1:${settings.port}`

    const unreachable = (message: string) =>
      new ServiceUnreachable({
        message: [
          `merge-queue serve on 127.0.0.1:${settings.port} did not answer (${message}): start it`,
          `(merge-queue serve), or check the port in ${settings.configFile}`
        ].join(' ')
      })

    /** A request's answer decoded as `schema`; a refusal decoded as the API's error. */
    const send = <S extends Schema.Top & { readonly DecodingServices: never }>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S
    ): Effect.Effect<S['Type'], ClientError> =>
      http.execute(request).pipe(
        Effect.mapError(error => unreachable(error.message)),
        Effect.flatMap(response =>
          response.status >= 200 && response.status < 300
            ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(
                Effect.mapError(error => unreachable(`an unreadable answer: ${error.message}`))
              )
            : HttpClientResponse.schemaBodyJson(ApiError)(response).pipe(
                Effect.mapError(() => unreachable(`answered ${response.status}`)),
                Effect.flatMap(body =>
                  Effect.fail(
                    new ServiceRefused({
                      status: response.status,
                      reason: body.error,
                      detail: body.detail
                    })
                  )
                )
              )
        )
      )

    const get = <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      schema: S
    ) => send(HttpClientRequest.get(`${base}${path}`), schema)

    const post = <S extends Schema.Top & { readonly DecodingServices: never }>(
      path: string,
      body: Schema.Json,
      schema: S
    ) =>
      settings.token.pipe(
        Effect.flatMap(token =>
          send(
            HttpClientRequest.post(`${base}${path}`).pipe(
              HttpClientRequest.bearerToken(token),
              HttpClientRequest.bodyJsonUnsafe(body)
            ),
            schema
          )
        )
      )

    const entryPath = (id: string) => `/api/merges/${encodeURIComponent(id)}`

    const operations: MergeQueueClientOperations = {
      status: get('/api/status', Status),
      merge: body => post('/api/merges', body, StatusEntry),
      entry: id => get(entryPath(id), StatusEntry),
      log: id => get(`${entryPath(id)}/log`, EntryLog).pipe(Effect.map(body => body.lines)),
      cancel: id => post(`${entryPath(id)}/cancel`, {}, StatusEntry),
      move: body => post('/api/queues/move', body, StatusQueue),
      urgent: body => post('/api/box/urgent', body, BoxHintsAnswer),
      parity: id => post(`${entryPath(id)}/parity`, {}, ParityReport)
    }

    return operations
  })

/** The client as a layer. */
export const mergeQueueClientLayer = (settings: ClientSettings) =>
  Layer.effect(MergeQueueClient)(makeMergeQueueClient(settings))
