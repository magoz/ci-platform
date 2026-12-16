import { Context, Effect, Layer } from 'effect'
import { HttpClient } from 'effect/http'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'

class Example extends Context.Service<Example, { readonly ok: boolean }>()('@fixture/Example') {}

// Requires the root client instead of building a transport.
export const ExampleLive = Layer.effect(
  Example,
  Effect.gen(function* () {
    yield* HttpClient.HttpClient

    return { ok: true }
  })
)

// Agent options alone do not build a transport.
export const AgentOptions = NodeHttpClient.layerAgentOptions({})

// Non-transport destructuring and unrelated star re-exports stay allowed.
const { layerAgentOptions } = NodeHttpClient
export const DestructuredAgentOptions = layerAgentOptions({})
export * from 'effect/Option'
