/**
 * A fake JSON-RPC server that serves the session-key registry's events and
 * expiries, for tests that run `filecoin login` in process.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { sessionKeyRegistry } from '@filoz/synapse-core/abis'
import { calibration } from '@filoz/synapse-core/chains'
import { FwssPermissions } from '@filoz/synapse-core/session-key'
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAbiItem,
  type Hex,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, beforeEach } from 'vitest'
import type { ScopeId } from '../src/auth/scopes.ts'
import { openConfig, tempDir } from './helpers.ts'

/** The owner wallet's private key (Anvil #0), so tests can issue Grants as the console does. */
export const OWNER_KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

/** The wallet that approves session keys on the fake chain. */
export const OWNER: Address = privateKeyToAccount(OWNER_KEY).address
/** Tomorrow, in Unix seconds. */
export const LATER = BigInt(Math.floor(Date.now() / 1000) + 86_400)
/** Yesterday, in Unix seconds. */
export const EARLIER = BigInt(Math.floor(Date.now() / 1000) - 86_400)

/** One approval the fake registry holds. */
type Approval = {
  signer: Address
  scopes: ScopeId[]
  expiry: bigint
  block: bigint
}

/** The fake chain: its height and the approvals the owner signed. */
export const chain = { block: 100n, approvals: [] as Approval[] }

/**
 * Test hooks. `beforeCall` runs once, before the next `eth_call` is
 * answered, so a test can run something while a login waits for the chain.
 */
export const hooks: {
  beforeCall?: (() => Promise<void>) | undefined
  /** `eth_call` requests answered since the test started. */
  calls: number
  /** Total JSON-RPC requests of any method answered since the test started. */
  requests: number
} = { calls: 0, requests: 0 }

/** Approve `signer` for `scopes`, as the Filecoin Pay console would. */
export function approve(
  signer: string,
  scopes: ScopeId[],
  expiry = LATER
): void {
  chain.block += 1n
  chain.approvals.push({
    signer: signer as Address,
    scopes,
    expiry,
    block: chain.block,
  })
}

/** Encode an `AuthorizationsUpdated` log for an approval. */
function authorizationLog(approval: Approval) {
  const event = getAbiItem({
    abi: sessionKeyRegistry,
    name: 'AuthorizationsUpdated',
  })
  return {
    address: calibration.contracts.sessionKeyRegistry.address,
    topics: encodeEventTopics({
      abi: [event],
      eventName: 'AuthorizationsUpdated',
      args: { identity: OWNER },
    }),
    data: encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'uint256' },
        { type: 'bytes32[]' },
        { type: 'string' },
      ],
      [
        approval.signer,
        approval.expiry,
        approval.scopes.map((scope) => FwssPermissions[scope]),
        'filecoin',
      ]
    ),
    blockNumber: numberToHex(approval.block),
    blockHash: `0x${'ab'.repeat(32)}`,
    transactionHash: `0x${'cd'.repeat(32)}`,
    transactionIndex: '0x0',
    logIndex: '0x0',
    removed: false,
  }
}

/** Answer a registry `authorizationExpiry` call. */
function expiryOf(callData: Hex): Hex {
  const { args } = decodeFunctionData({
    abi: sessionKeyRegistry,
    data: callData,
  }) as { args: readonly [Address, Address, Hex] }
  const [identity, signer, permission] = args
  let expiry = 0n
  for (const approval of chain.approvals) {
    if (
      isAddressEqual(identity, OWNER) &&
      isAddressEqual(signer, approval.signer) &&
      approval.scopes.some((scope) => FwssPermissions[scope] === permission)
    ) {
      expiry = approval.expiry
    }
  }
  return encodeFunctionResult({
    abi: sessionKeyRegistry,
    functionName: 'authorizationExpiry',
    result: expiry,
  })
}

/** Answer one JSON-RPC request from the fake chain. */
function rpc(method: string, params: unknown[]): unknown {
  if (method === 'eth_chainId') return numberToHex(calibration.id)
  if (method === 'eth_blockNumber') return numberToHex(chain.block)
  if (method === 'eth_getLogs') {
    const [filter] = params as [{ fromBlock: Hex; toBlock: Hex }]
    const from = BigInt(filter.fromBlock)
    const to = BigInt(filter.toBlock)
    return chain.approvals
      .filter((approval) => approval.block >= from && approval.block <= to)
      .map(authorizationLog)
  }
  if (method === 'eth_call') {
    const [call] = params as [{ data: Hex }]
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data })
    const calls = args[0] as readonly { callData: Hex }[]
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: calls.map((c) => ({
        success: true,
        returnData: expiryOf(c.callData),
      })),
    })
  }
  throw new Error(`Unexpected ${method}`)
}

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', async () => {
    const request = JSON.parse(body) as {
      id: number
      method: string
      params: unknown[]
    }
    hooks.requests += 1
    if (request.method === 'eth_call') hooks.calls += 1
    const hook = request.method === 'eth_call' ? hooks.beforeCall : undefined
    if (hook) {
      hooks.beforeCall = undefined
      await hook()
    }
    let reply: Record<string, unknown>
    try {
      reply = { result: rpc(request.method, request.params) }
    } catch (error) {
      reply = { error: { code: -32601, message: String(error) } }
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }))
  })
})

/**
 * Start the fake registry for the current test file and return the env of
 * every run: a temporary folder (`FILECOIN_CONFIG_DIR`) and the fake RPC.
 * Each test starts with no saved session and an empty chain.
 */
export function useRegistry(): Record<string, string> {
  const env: Record<string, string> = {}
  beforeAll(async () => {
    const dir = await tempDir()
    env.FILECOIN_CONFIG_DIR = join(dir, 'filecoin')
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    env.FILECOIN_RPC_URL = `http://127.0.0.1:${port}`
  })
  afterAll(() => server.close())
  beforeEach(() => {
    openConfig(env.FILECOIN_CONFIG_DIR as string).delete('sessions.calibration')
    chain.block = 100n
    chain.approvals = []
    hooks.beforeCall = undefined
    hooks.calls = 0
    hooks.requests = 0
  })
  return env
}
