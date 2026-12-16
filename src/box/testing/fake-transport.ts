import { Clock, Effect, Layer, Option, Ref } from 'effect'
import type { Schema } from 'effect'
import {
  GitHubBudgetExhausted,
  GitHubRateLimited,
  GitHubRequestFailed,
  GitHubUnreachable
} from '../../github/errors.ts'
import { GitHubTransport } from '../../github/transport.ts'
import type { GitHubTransportOperations } from '../../github/transport.ts'

/**
 * GitHub's REST answers by path, for the box status's tests: a GET answers the body set for its
 * path (404 when none), or fails rate limited while a limit is set; every call and its seed's
 * ETag are kept.
 */
export const fakeBoxTransport = Effect.gen(function* () {
  const bodies = yield* Ref.make<ReadonlyMap<string, Schema.Json>>(new Map())
  const calls = yield* Ref.make<ReadonlyArray<string>>([])
  const seeds = yield* Ref.make<ReadonlyArray<string | undefined>>([])
  const limited = yield* Ref.make<number | undefined>(undefined)
  // Paths whose requests get no answer (a reset connection), until set answering again.
  const unreachable = yield* Ref.make<ReadonlySet<string>>(new Set())
  // Requests admitted this hour, against the budget (a refused one is not counted).
  const used = yield* Ref.make(0)
  const budget = yield* Ref.make(1500)

  const operations: GitHubTransportOperations = {
    request: call =>
      Effect.gen(function* () {
        yield* Ref.update(calls, list => [...list, call.path])
        yield* Ref.update(seeds, list => [...list, call.seed?.etag])

        const until = yield* Ref.get(limited)
        const now = yield* Clock.currentTimeMillis

        if (until !== undefined && until > now) {
          return yield* new GitHubRateLimited({ until, message: 'rate limited' })
        }

        const spent = yield* Ref.get(used)
        const ceiling = yield* Ref.get(budget)

        if (spent >= ceiling) {
          return yield* new GitHubBudgetExhausted({
            until: now + 3_600_000,
            used: spent,
            budget: ceiling
          })
        }

        yield* Ref.update(used, count => count + 1)

        if ((yield* Ref.get(unreachable)).has(call.path)) {
          return yield* new GitHubUnreachable({
            method: call.method,
            path: call.path,
            message: 'connection reset'
          })
        }

        const body = (yield* Ref.get(bodies)).get(call.path)

        if (body === undefined) {
          return yield* new GitHubRequestFailed({
            method: call.method,
            path: call.path,
            status: 404,
            message: 'Not Found'
          })
        }

        return { status: 200, body: Option.some(body) }
      }),
    usage: Effect.gen(function* () {
      const until = yield* Ref.get(limited)

      return {
        used: yield* Ref.get(used),
        budget: yield* Ref.get(budget),
        remaining: Option.none(),
        blockedUntil: Option.fromNullishOr(until)
      }
    })
  }

  return {
    layer: Layer.succeed(GitHubTransport)(operations),
    /** GitHub's answer to `path` (none: 404). */
    setAnswer: (path: string, body: Schema.Json | undefined) =>
      Ref.update(bodies, map => {
        const next = new Map(map)

        if (body === undefined) next.delete(path)
        else next.set(path, body)

        return next
      }),
    /** Every path asked, in order. */
    calls: Ref.get(calls),
    /** The ETag of each call's seed, in order (none: asked without one). */
    seeds: Ref.get(seeds),
    /** `merge-queue`'s hourly budget (1500 unless set). */
    setBudget: (requests: number) => Ref.set(budget, requests),
    /** Requests fail rate limited until this time (none: they answer again). */
    setRateLimited: (until: number | undefined) => Ref.set(limited, until),
    /** Requests of `path` get no answer (`false`: they answer again). */
    setUnreachable: (path: string, gone: boolean) =>
      Ref.update(unreachable, paths => {
        const next = new Set(paths)

        if (gone) next.add(path)
        else next.delete(path)

        return next
      })
  }
})
