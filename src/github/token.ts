import { Context, Deferred, Effect, Layer, Option, Redacted, Ref } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { command, commandOutput } from '../process/command-output.ts'
import { GitHubTokenUnavailable } from './errors.ts'

export type GitHubTokenOperations = {
  /** The token, read once and kept. */
  readonly current: Effect.Effect<Redacted.Redacted<string>, GitHubTokenUnavailable>
  /** Reads the token again (after GitHub refused the kept one), and keeps the new one. */
  readonly refresh: Effect.Effect<Redacted.Redacted<string>, GitHubTokenUnavailable>
}

/**
 * The owner's GitHub token, as `gh auth token` prints it (`gh`'s own login, with the `workflow`
 * scope on box). `merge-queue` never reads a credential file: it asks `gh`, and keeps the answer
 * redacted, so no log or error can print it.
 */
export class GitHubToken extends Context.Service<GitHubToken, GitHubTokenOperations>()(
  '@merge-queue/GitHubToken'
) {}

const unavailable = (message: string) => new GitHubTokenUnavailable({ message })

/** `gh auth token`'s output as a token: one non-empty line, or no token. */
export const parseToken = (stdout: string) =>
  Option.liftPredicate(stdout.trim(), token => token !== '' && !/\s/u.test(token)).pipe(
    Option.map(token => Redacted.make(token))
  )

const readToken = commandOutput(command('.', 'gh', ['auth', 'token'])).pipe(
  Effect.mapError(() => unavailable('gh could not run')),
  Effect.flatMap(({ exitCode, stdout }) =>
    exitCode === 0
      ? Effect.fromOption(parseToken(stdout)).pipe(
          Effect.mapError(() => unavailable('gh auth token printed no token'))
        )
      : Effect.fail(unavailable(`gh auth token exited ${exitCode}: logged out?`))
  )
)

/**
 * The token from `gh auth token`, read on first use. A refresh is single-flight: callers that ask
 * while one runs (several requests refused at once) wait for its answer, so `gh` runs once.
 */
export const GitHubTokenLive = Layer.effect(GitHubToken)(
  Effect.gen(function* () {
    const kept = yield* Ref.make(Option.none<Redacted.Redacted<string>>())

    const inFlight = yield* Ref.make(
      Option.none<Deferred.Deferred<Redacted.Redacted<string>, GitHubTokenUnavailable>>()
    )

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const read = readToken.pipe(
      Effect.tap(token => Ref.set(kept, Option.some(token))),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    )

    const refresh = Effect.gen(function* () {
      const fresh = yield* Deferred.make<Redacted.Redacted<string>, GitHubTokenUnavailable>()

      type Flight = Deferred.Deferred<Redacted.Redacted<string>, GitHubTokenUnavailable>

      const [leads, awaited] = yield* Ref.modify(
        inFlight,
        (current): readonly [readonly [boolean, Flight], Option.Option<Flight>] =>
          Option.match(current, {
            onNone: () => [[true, fresh], Option.some(fresh)],
            onSome: running => [[false, running], current]
          })
      )

      if (leads) {
        yield* read.pipe(
          Effect.exit,
          Effect.flatMap(exit => Deferred.done(fresh, exit)),
          Effect.ensuring(Ref.set(inFlight, Option.none())),
          Effect.uninterruptible
        )
      }

      return yield* Deferred.await(awaited)
    })

    return {
      current: Ref.get(kept).pipe(
        Effect.flatMap(token =>
          Option.match(token, { onNone: () => refresh, onSome: Effect.succeed })
        )
      ),
      refresh
    }
  })
)

/** A fixed token, for tests. */
export const gitHubTokenTest = (token: string) =>
  Layer.succeed(GitHubToken)({
    current: Effect.succeed(Redacted.make(token)),
    refresh: Effect.succeed(Redacted.make(token))
  })
