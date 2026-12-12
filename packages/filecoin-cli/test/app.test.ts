import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createPublicClient, http } from 'viem'
import { getBlockNumber } from 'viem/actions'
import { onTestFinished, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { driverOf } from '../src/handlers/context.ts'
import { openConfig, tempDir } from './helpers.ts'

test('a scoped app client cancels an in-flight RPC request and rejects later ones', {
  timeout: 5000,
}, async () => {
  let requests = 0
  let onRequest: (() => void) | undefined
  let onClose: (() => void) | undefined
  const seen = new Promise<void>((resolve) => {
    onRequest = resolve
  })
  const closed = new Promise<void>((resolve) => {
    onClose = resolve
  })
  const server = createServer((req) => {
    requests++
    req.on('close', () => onClose?.())
    onRequest?.()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const dir = await tempDir()
  const controller = new AbortController()
  const app = createApp({
    config: openConfig(dir),
    dir,
    rpcUrl: `http://127.0.0.1:${port}`,
    signal: controller.signal,
  })

  const inflight = getBlockNumber(app.client, { cacheTime: 0 })
  await seen
  controller.abort('SIGTERM')
  await assert.rejects(inflight)
  await closed
  await assert.rejects(getBlockNumber(app.client, { cacheTime: 0 }))
  assert.equal(requests, 1, 'no request starts after the abort')
})

test('a scoped http client keeps its request timeout', {
  timeout: 5000,
}, async () => {
  // Accepts connections but never answers, like a stuck RPC endpoint.
  const server = createServer(() => undefined)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const client = createPublicClient({
    transport: http(`http://127.0.0.1:${port}`, {
      timeout: 200,
      retryCount: 0,
    }),
  }).scope({ signal: new AbortController().signal })

  await assert.rejects(getBlockNumber(client, { cacheTime: 0 }), {
    name: 'TimeoutError',
  })
})

test('driverOf names the agent, a human, or automation', () => {
  assert.equal(driverOf({ agent: 'codex', interactive: false }), 'codex')
  assert.equal(driverOf({ agent: false, interactive: true }), 'human')
  assert.equal(driverOf({ agent: false, interactive: false }), 'automation')
})
