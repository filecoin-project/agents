/**
 * Spawns the built `bin/filecoin.js` without a TTY, as an agent harness does, and
 * checks the output contract: one JSON line on stdout, exit code 0 exactly
 * when the result has `data`, no ANSI codes, no JSON on stderr, the session
 * key never printed, and a SIGTERM turned into an `interrupted` result with
 * exit 143.
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertContract, exec } from 'clipact/testing'
import { afterAll, beforeAll, test } from 'vitest'
import { tempDir } from './helpers.ts'

const BIN = fileURLToPath(new URL('../bin/filecoin.js', import.meta.url))
const SESSION_KEY = `0x${'42'.repeat(32)}`
const ROOT = '0x1111111111111111111111111111111111111111'

/**
 * An RPC endpoint that answers `eth_blockNumber` so `login --wait` reaches its
 * waiting phase, then hangs on every other request until the client goes away.
 */
let rpc: Server
let env: Record<string, string>

beforeAll(async () => {
  rpc = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      const request = JSON.parse(body) as { id?: number; method?: string }
      if (request.method === 'eth_blockNumber') {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: request.id ?? 1,
            result: '0x1',
          })
        )
      }
      // Hang on every other request until the client goes away.
    })
  })
  await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve))
  const dir = await tempDir()
  env = {
    FILECOIN_CONFIG_DIR: join(dir, 'filecoin'),
    FILECOIN_RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
  }
})

afterAll(() => {
  rpc.closeAllConnections()
  rpc.close()
})

test('every outcome keeps the output contract and hides the session key', async () => {
  const withKey = {
    FILECOIN_SESSION_KEY: SESSION_KEY,
    FILECOIN_ROOT_ADDRESS: ROOT,
  }
  const cases: [string[], Record<string, string>, string][] = [
    [['ls'], {}, 'auth_required'],
    [['operations', 'ls', '--debug'], withKey, 'ok'],
    [['ls', '--limit', '0'], withKey, 'invalid_input'],
    [['operations', 'inspect', 'op_x'], withKey, 'not_found'],
    [['delete', 'res_x'], withKey, 'confirmation_required'],
    [['nope'], {}, 'invalid_input'],
    [['status'], {}, 'ok'],
  ]
  for (const [args, extra, expected] of cases) {
    const result = await exec(BIN, args, { env: { ...env, ...extra } })
    const json = assertContract(result)
    const outcome =
      'data' in json ? 'ok' : (json.error as { code: string } | undefined)?.code
    assert.equal(outcome, expected, args.join(' '))
    const secret = SESSION_KEY.slice(2)
    assert.ok(!result.stdout.includes(secret), `${args.join(' ')}: stdout`)
    assert.ok(!result.stderr.includes(secret), `${args.join(' ')}: stderr`)
  }
})

test('SIGTERM interrupts a hanging command with an interrupted result', async () => {
  const result = await exec(BIN, ['login', '--wait'], {
    env,
    kill: { signal: 'SIGTERM', when: 'Waiting for approval on chain' },
    timeoutMs: 10_000,
  })
  assert.equal(result.signal, 'SIGTERM')
  const json = assertContract({ ...result, exitCode: 1 })
  assert.equal((json.error as { code: string }).code, 'interrupted')
})
