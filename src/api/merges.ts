import { Schema } from 'effect'
import { Sha } from '../github/types.ts'
import { QueueRefusalReason } from '../queue/queues.ts'

/**
 * `POST /api/merges`: one merge to queue (`merge-queue merge`). `repo` is `web` or `acme/web`, one
 * of the repositories `merge-queue` keeps a queue for. Answered `201` with the entry
 * (`StatusEntry`).
 */
export const MergeBody = Schema.Struct({
  repo: Schema.String,
  pr: Schema.Int.check(Schema.isGreaterThan(0)),
  head: Sha,
  review: Schema.String,
  dry: Schema.optionalKey(Schema.Boolean),
  ciChangesReviewed: Schema.optionalKey(Schema.Boolean),
  watchDeploy: Schema.optionalKey(Schema.Boolean),
  /** Into the urgent lane, ahead of every normal entry (a gating one is never interrupted). */
  urgent: Schema.optionalKey(Schema.Boolean)
})

export type MergeBody = typeof MergeBody.Type

/** Where `POST /api/queues/move` puts a waiting entry (`merge-queue queue move`). */
export const MoveTo = Schema.Union([
  Schema.Literals(['first', 'urgent', 'normal']),
  Schema.Struct({ after: Schema.Int })
])

export type MoveTo = typeof MoveTo.Type

/** `POST /api/queues/move`: answered with the queue (`StatusQueue`). */
export const MoveBody = Schema.Struct({
  repo: Schema.String,
  pr: Schema.Int.check(Schema.isGreaterThan(0)),
  to: MoveTo
})

export type MoveBody = typeof MoveBody.Type

/** `GET /api/merges/<id>/log`. */
export const EntryLog = Schema.Struct({ lines: Schema.Array(Schema.String) })

/**
 * Why a request was refused: a refusal of the queues; the body unreadable; a POST without the
 * bearer token, or not JSON; a `Host` that is not this service's loopback address (a page in a
 * browser reaching it through a name it rebinds); or `merge-queue`'s own failure.
 */
export const ApiErrorReason = Schema.Union([
  QueueRefusalReason,
  Schema.Literals([
    'BAD_REQUEST',
    'UNAUTHORIZED',
    'FORBIDDEN_HOST',
    'UNSUPPORTED_MEDIA_TYPE',
    'INTERNAL'
  ])
])

export type ApiErrorReason = typeof ApiErrorReason.Type

/**
 * Every refusal's body: `400` unreadable, `401` no token, `403` another host, `404` unknown, `409`
 * refused as things stand, `415` not JSON, `500`.
 */
export const ApiError = Schema.Struct({ error: ApiErrorReason, detail: Schema.String })

export type ApiError = typeof ApiError.Type
