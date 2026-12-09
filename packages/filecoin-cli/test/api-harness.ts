/**
 * Shared MSW, SQLite, and CLI test harness for commands that query
 * filecoin-api (`delete`, `inspect`, `datasets`, `ls`).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before } from 'node:test'
import type { PieceWithDataSet } from '@filecoin-project/api-client'
import * as Piece from '@filoz/synapse-core/piece'
import { assertContract, invoke } from 'clipact/testing'
import { setupServer } from 'msw/node'
import { CID } from 'multiformats/cid'
import * as raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import { cli } from '../src/cli.ts'
import { openDatabase } from '../src/state/db.ts'
import { type Resource, saveResource } from '../src/state/resources.ts'

export const API = 'http://api.test'
export const RPC = 'http://rpc.test/'
export const SESSION_KEY = `0x${'11'.repeat(32)}`
export const ROOT = '0x1111111111111111111111111111111111111111'
export const OTHER = '0x2222222222222222222222222222222222222222'
export const CALIBRATION = '314159'

/** Options for {@link setupApiTest}. */
export type ApiTestOptions = {
  /** Additional environment variables merged into every CLI run. */
  extraEnv?: Record<string, string>
  /** Extra cleanup run in `afterEach` alongside `server.resetHandlers()`. */
  onAfterEach?: () => void
}

/**
 * Wire up an isolated config dir, MSW server, and contract-checked `run()`
 * helper for a filecoin-api command test file.
 */
export function setupApiTest(options: ApiTestOptions = {}) {
  const env: Record<string, string> = {
    FILECOIN_API_URL: API,
    FILECOIN_SESSION_KEY: SESSION_KEY,
    FILECOIN_ROOT_ADDRESS: ROOT,
    ...options.extraEnv,
  }
  const server = setupServer()
  let work = ''

  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'filecoin-api-test-'))
    env.FILECOIN_CONFIG_DIR = join(work, 'filecoin')
    server.listen({ onUnhandledFrame: 'error' })
  })
  afterEach(() => {
    server.resetHandlers()
    options.onAfterEach?.()
  })
  after(async () => {
    server.close()
    await rm(work, { recursive: true, force: true })
  })

  /** Run the CLI in process and return the contract-checked JSON result. */
  async function run(
    args: string[],
    extra: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    return assertContract(
      await invoke(cli, args, { env: { ...env, ...extra } })
    )
  }

  /** Save a managed resource in this test's local SQLite state. */
  function saveTestResource(
    overrides: Partial<Resource> & Pick<Resource, 'ref' | 'pieceCid'>
  ): Resource {
    const resource: Resource = {
      kind: 'folder',
      name: 'site',
      chainId: CALIBRATION,
      payer: ROOT,
      size: 2048,
      copies: [
        {
          providerId: '9',
          dataSetId: '39723',
          pieceId: '0',
          serviceURL: 'https://calib.ezpdpz.net',
        },
      ],
      status: 'active',
      createdAt: '2026-11-13T00:00:00.000Z',
      ...overrides,
    }
    const db = openDatabase(env.FILECOIN_CONFIG_DIR as string)
    saveResource(db, resource)
    db.close()
    return resource
  }

  return { server, env, run, saveTestResource }
}

/** Extract the error code from a contract-checked CLI JSON response. */
export function errorCode(json: Record<string, unknown>): string | undefined {
  return (json.error as { code?: string } | undefined)?.code
}

/** Build a filecoin-api piece fixture owned by {@link ROOT} on provider 9. */
export function apiPiece(
  dataSetId: string,
  pieceId: string,
  overrides: Partial<PieceWithDataSet> = {}
): PieceWithDataSet {
  return {
    dataSetId,
    pieceId,
    pieceCid: `bafkzcibpiece${dataSetId}x${pieceId}`,
    rootCid: null,
    size: 2048,
    metadata: null,
    removed: false,
    addedAtBlock: '3000002',
    removedAtBlock: null,
    updatedAtBlock: '3000002',
    payer: ROOT,
    providerId: '9',
    ...overrides,
  }
}

/** Compute a valid PieceCID for `text` so `Piece.tryFrom` accepts it. */
export function pieceCidOf(text: string): string {
  const hasher = Piece.hasher()
  hasher.write(new TextEncoder().encode(text.repeat(64)))
  return hasher.finalize().toString()
}

/** Compute a raw CIDv1 for `text` that is not a PieceCID, standing in for a root. */
export async function rootCidOf(text: string): Promise<CID> {
  return CID.create(
    1,
    raw.code,
    await sha256.digest(new TextEncoder().encode(text))
  )
}
