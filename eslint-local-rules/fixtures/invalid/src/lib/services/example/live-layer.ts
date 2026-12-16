import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { layerNodeHttp, layerNodeHttpNoAgent } from '@effect/platform-node/NodeHttpClient'
import { FetchHttpClient } from 'effect/http'
import { layer as fetchLayer } from 'effect/http/FetchHttpClient'
export { layerNodeHttp as reexported } from '@effect/platform-node/NodeHttpClient'

export const NodeLive = NodeHttpClient.layerNodeHttp
export const NoAgentLive = NodeHttpClient.layerNodeHttpNoAgent
export const ComputedLive = NodeHttpClient['layerNodeHttp']
export const FetchLive = FetchHttpClient.layer
export const UndiciLive = NodeHttpClient.layerUndici
export const NodeClient = NodeHttpClient.makeNodeHttp
const { layerUndiciNoDispatcher, makeUndici } = NodeHttpClient
export * from '@effect/platform-node/NodeHttpClient'

export { fetchLayer, layerNodeHttp, layerNodeHttpNoAgent, layerUndiciNoDispatcher, makeUndici }
