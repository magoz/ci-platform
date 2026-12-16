import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import { FetchHttpClient } from 'effect/http'
import { expect, it } from 'vitest'

it('keeps test files free to build real transports', () => {
  expect(NodeHttpClient.layerNodeHttp).toBeDefined()
  expect(FetchHttpClient.layer).toBeDefined()
})
