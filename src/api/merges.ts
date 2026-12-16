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

/**
 * `POST /api/box/urgent`: hints run `run` of `repo` urgent to the minter for `hours` (6 when
 * absent), or drops that hand hint (`clear`). Answered with the hints now (`BoxHintsAnswer`).
 */
export const UrgentBody = Schema.Struct({
  repo: Schema.String,
  run: Schema.Int.check(Schema.isGreaterThan(0)),
  hours: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0.1, maximum: 24 }))),
  clear: Schema.optionalKey(Schema.Boolean)
})

export type UrgentBody = typeof UrgentBody.Type

const hintFields = {
  repo: Schema.String,
  /** Unix seconds: the minter ignores the hint from then on. */
  until: Schema.Number,
  /** Who gave it: `merge-queue` (an urgent merge's gate) or by hand (`merge-queue box urgent`). */
  by: Schema.Literals(['merge-queue', 'hand']),
  /** The entry whose gate it is (`merge-queue`'s own hints). */
  entry: Schema.optionalKey(Schema.String)
}

/**
 * One hint to the minter, as box-hints.json holds it: a run by its id, urgent (ahead of the gates)
 * or release (a gate run: the minter reads it on its own when GitHub's lists leave it out), or (an
 * urgent merge's gate dispatched, its run's id not known yet) every run on its gate branch,
 * `gate/pr-<N>`, urgent only.
 */
export const BoxHint = Schema.Union([
  Schema.Struct({ ...hintFields, class: Schema.Literals(['urgent', 'release']), run: Schema.Int }),
  Schema.Struct({ ...hintFields, class: Schema.Literal('urgent'), branch: Schema.NonEmptyString })
])

export type BoxHint = typeof BoxHint.Type

/**
 * The minter's urgent hints, as `merge-queue` gives them, and whether box-hints.json holds them
 * (`written`: false when the write failed, so the minter does not see them; the log says why).
 */
export const BoxHintsAnswer = Schema.Struct({
  hints: Schema.Array(BoxHint),
  written: Schema.Boolean
})

export type BoxHintsAnswer = typeof BoxHintsAnswer.Type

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
    /** A run hinted by hand has already finished (`POST /api/box/urgent`). */
    'RUN_FINISHED',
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
