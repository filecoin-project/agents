import assert from 'node:assert/strict'
import { once } from 'node:events'
import { HttpResponse, http } from 'msw'
import { getBlockNumber } from 'viem/actions'
import { test } from 'vitest'
import { createApp } from '../src/app.ts'
import { driverOf } from '../src/handlers/context.ts'
import { openConfig, tempDir } from './helpers.ts'
import { server } from './server.ts'

test('a scoped app client cancels an in-flight RPC request and rejects later ones', {
  timeout: 5000,
}, async () => {
  const rpcUrl = 'https://rpc.test/'
  const seen = Promise.withResolvers<AbortSignal>()
  let requests = 0
  server.use(
    http.post(rpcUrl, async ({ request }) => {
      requests++
      seen.resolve(request.signal)
      await once(request.signal, 'abort')
      return HttpResponse.error()
    })
  )
  const dir = await tempDir()
  const controller = new AbortController()
  const app = createApp({
    config: openConfig(dir),
    dir,
    rpcUrl,
    signal: controller.signal,
  })

  const inflight = getBlockNumber(app.client, { cacheTime: 0 })
  const signal = await seen.promise
  controller.abort('SIGTERM')
  await assert.rejects(inflight)
  assert.equal(signal.aborted, true)
  await assert.rejects(getBlockNumber(app.client, { cacheTime: 0 }))
  assert.equal(requests, 1, 'no request starts after the abort')
})

test('driverOf names the agent, a human, or automation', () => {
  assert.equal(driverOf({ agent: 'codex', interactive: false }), 'codex')
  assert.equal(driverOf({ agent: false, interactive: true }), 'human')
  assert.equal(driverOf({ agent: false, interactive: false }), 'automation')
})
