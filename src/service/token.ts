import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Effect, FileSystem, Path, Predicate, Redacted, Schema } from 'effect'

/** The API token could not be read or made: where, and why (never the token). */
export class TokenUnavailable extends Schema.TaggedError<TokenUnavailable>()('TokenUnavailable', {
  file: Schema.String,
  message: Schema.String
}) {}

// A token is 64 hex digits (32 random bytes).
const tokenPattern = /^[0-9a-f]{64}$/u

/**
 * The bearer token every mutating API call must carry (`merge-queue serve` and the CLI share it;
 * Panel only reads): the file `file` (0600), made with a fresh random token when missing. A file
 * that holds no token, or that others may read, is refused rather than used.
 */
export const ensureToken = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const unavailable = (message: string) => new TokenUnavailable({ file, message })

    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(error => unavailable(error.message)))

    const made = randomBytes(32).toString('hex')

    // Made only when missing (`wx`): two processes never write two tokens.
    yield* fs.writeFileString(file, `${made}\n`, { flag: 'wx', mode: 0o600 }).pipe(
      Effect.catchIf(
        error => Predicate.isTagged(error.reason, 'AlreadyExists'),
        () => Effect.void
      ),
      Effect.mapError(error => unavailable(error.message))
    )

    const info = yield* fs.stat(file).pipe(Effect.mapError(error => unavailable(error.message)))

    if ((info.mode & 0o077) !== 0) {
      return yield* unavailable(`others may read it: run chmod 600 ${file}`)
    }

    const token = (yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(error => unavailable(error.message)))).trim()

    if (!tokenPattern.test(token))
      return yield* unavailable(
        'it holds no token (64 hex digits): delete it, then restart merge-queue serve to make one'
      )

    return Redacted.make(token)
  })

/**
 * The token as a client reads it (`merge-queue serve` makes it; a client never does): refused when
 * the file is missing (no service has started), when others may read it, or when it holds no token.
 */
export const readToken = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const unavailable = (message: string) => new TokenUnavailable({ file, message })

    const info = yield* fs
      .stat(file)
      .pipe(
        Effect.mapError(() =>
          unavailable('missing: start merge-queue serve once (it makes the token), then try again')
        )
      )

    if ((info.mode & 0o077) !== 0) {
      return yield* unavailable(`others may read it: run chmod 600 ${file}`)
    }

    const token = (yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(error => unavailable(error.message)))).trim()

    if (!tokenPattern.test(token))
      return yield* unavailable(
        'it holds no token (64 hex digits): delete it, then restart merge-queue serve to make one'
      )

    return Redacted.make(token)
  })

/** Whether `given` is `token`, compared in constant time. */
export const isToken = (token: Redacted.Redacted<string>, given: string) => {
  const expected = Buffer.from(Redacted.value(token))
  const actual = Buffer.from(given)

  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
