import { Schema } from 'effect'

/**
 * `GET /api/health`'s body, the API's first contract: the server and its clients (the Bun smoke
 * test now; `merge-queue status` and Panel for `/api/status` later) decode the one schema.
 */
export const Health = Schema.Struct({
  ok: Schema.Literal(true),
  /** `<package version>+<commit>` from a build, `<package version>+dev` from source. */
  version: Schema.String,
  /**
   * The nonce `merge-queue serve --nonce` was given, so a client knows it reached that very
   * process.
   */
  nonce: Schema.optionalKey(Schema.String)
})

export type Health = typeof Health.Type
