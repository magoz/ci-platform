import { Effect, Layer, Option, Predicate, Ref, Schema } from 'effect'
import { Headers, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'
import type { HttpClientRequest } from 'effect/http'

/** One scripted answer: a response, the network failing, or no answer ever. */
export type FakeAnswer =
  | {
      readonly status: number
      readonly body?: Schema.Json | undefined
      readonly headers?: Readonly<Record<string, string>> | undefined
    }
  | 'unreachable'
  | 'hang'

/** A request the fake received, as the test reads it. */
export type FakeRequest = {
  readonly method: string
  /** The URL past `https://api.github.com/`. */
  readonly path: string
  readonly authorization: Option.Option<string>
  readonly ifNoneMatch: Option.Option<string>
  readonly body: Option.Option<Schema.Json>
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const requestBody = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, 'Uint8Array')
    ? Option.flatMap(Option.fromNullishOr(request.body.text), decodeJson)
    : Option.none()

/**
 * A scripted `HttpClient` for GitHub's API: each `METHOD path` key answers its scripted answers in
 * turn (the last one again once they run out), and every request is recorded. A request the
 * script does not name is the test's mistake: a defect, never a quiet 404.
 */
export const makeFakeHttp = (script: Readonly<Record<string, ReadonlyArray<FakeAnswer>>>) =>
  Effect.gen(function* () {
    const requests = yield* Ref.make<ReadonlyArray<FakeRequest>>([])
    const served = yield* Ref.make<ReadonlyMap<string, number>>(new Map())

    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const path = `${url.pathname.slice(1)}${url.search}`
        const key = `${request.method} ${path}`

        yield* Ref.update(requests, list => [
          ...list,
          {
            method: request.method,
            path,
            authorization: Headers.get(request.headers, 'authorization'),
            ifNoneMatch: Headers.get(request.headers, 'if-none-match'),
            body: requestBody(request)
          }
        ])

        const index = yield* Ref.modify(served, counts => {
          const count = counts.get(key) ?? 0

          return [count, new Map(counts).set(key, count + 1)] as const
        })

        const answers = script[key]

        if (answers === undefined || answers.length === 0) {
          return yield* Effect.die(`fake GitHub: no answer scripted for ${key}`)
        }

        const answer = answers[Math.min(index, answers.length - 1)] ?? answers[0]

        if (answer === 'hang') return yield* Effect.never

        if (answer === 'unreachable' || answer === undefined) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: 'unreachable' })
          })
        }

        return HttpClientResponse.fromWeb(
          request,
          new Response(
            answer.body === undefined || answer.status === 304 ? null : JSON.stringify(answer.body),
            { status: answer.status, headers: answer.headers ?? {} }
          )
        )
      })
    )

    return { layer: Layer.succeed(HttpClient.HttpClient)(client), requests: Ref.get(requests) }
  })
