/**
 * Shared encryption, CAR, local-state, and MSW provider fixtures reused by
 * `test/get.test.ts`, `test/get-decrypt.test.ts`, and `test/share.test.ts`.
 */
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  issueGrant,
  keyAgreementParams,
} from '@filecoin-project/encryption/grant'
import { parseCid } from '@filecoin-project/unixfs/cid'
import * as Piece from '@filoz/synapse-core/piece'
import { assertContract, invoke } from 'clipact/testing'
import { HttpResponse, http } from 'msw'
import type { Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { cli } from '../src/cli.ts'
import { openDatabase } from '../src/state/db.ts'
import { saveResource } from '../src/state/resources.ts'
import { DFS_CAR_ACCEPT } from '../src/storage/dag.ts'
import {
  inspectEncrypted,
  planEncrypted,
  stageEncrypted,
} from '../src/storage/encrypt.ts'
import { type Block, carStream, dfsBlocks } from './dfs-car.ts'
import { packFile } from './helpers.ts'
import { OWNER, OWNER_KEY } from './registry.ts'

export const API = 'http://api.test'
export const SP = 'http://sp.test/base'
export const CALIBRATION = 314159
/** The default group key a Grant from the console names. */
export const GROUP_KEY: Hex = '0x02ca08cf7e0222c8432adc159232b7eb'
/** The group key of filecoin-pin's golden envelopes. */
export const VECTOR_GROUP_KEY: Hex = '0x00112233445566778899aabbccddeeff'
/** filecoin-pin's golden envelopes, kept by the encryption package. */
export const GOLDEN = new URL(
  '../../encryption/test/fixtures/filecoin-pin/',
  import.meta.url
)

/** A packed CAR upload on disk with its root CID and PieceCID. */
export type PackedUpload = {
  car: string
  bytes: Uint8Array
  rootCid: string
  pieceCid: string
}

/** An outer CAR of `encrypted.fee`, plus the envelope bytes it wraps. */
export type OuterUpload = PackedUpload & { envelope: Uint8Array }

/** A stored piece: raw bytes and their PieceCID. */
export type StoredPiece = { bytes: Uint8Array; pieceCid: string }

/** Issue a format 2 Grant for `sessionKey`, as the console issues it. */
export function makeGrant(
  sessionKey: Hex,
  options: { groupKeyId?: Hex; group?: string; expires?: number } = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const expires = options.expires ?? now + 30 * 86_400
  return keyAgreementParams(sessionKey).then((params) =>
    issueGrant({
      owner: privateKeyToAccount(OWNER_KEY),
      groupKeyId: options.groupKeyId ?? GROUP_KEY,
      chainId: CALIBRATION,
      bearer: privateKeyToAccount(sessionKey).address,
      ...params,
      group: options.group,
      expires,
      now: Math.min(now, expires - 3600),
    })
  )
}

/** Build an env dict with isolated config dir, API URL, session key, and optional Grants. */
export function envWith(
  configDir: string,
  sessionKey: Hex,
  options: {
    owner?: Hex
    grant?: string
    extra?: Record<string, string>
  } = {}
): Record<string, string> {
  return {
    FILECOIN_CONFIG_DIR: configDir,
    FILECOIN_API_URL: API,
    FILECOIN_SESSION_KEY: sessionKey,
    FILECOIN_ROOT_ADDRESS: options.owner ?? OWNER,
    ...(options.grant == null ? {} : { FILECOIN_GRANT: options.grant }),
    ...options.extra,
  }
}

/** Run the CLI in process and return the contract-checked JSON result and stderr. */
export async function runCli(
  args: string[],
  env: Record<string, string>
): Promise<{ json: Record<string, unknown>; stderr: string }> {
  const result = await invoke(cli, args, { env })
  return { json: assertContract(result), stderr: result.stderr }
}

/** Compute the PieceCID of `bytes`. */
export function asPiece(bytes: Uint8Array): StoredPiece {
  const hasher = Piece.hasher()
  hasher.write(bytes)
  return { bytes, pieceCid: hasher.finalize().toString() }
}

/** Pack an FEE envelope as the outer single-file CAR `put --encrypt` uploads. */
export async function packOuter(
  workDir: string,
  envelope: Uint8Array,
  name: string
): Promise<OuterUpload> {
  const dir = join(workDir, 'outer', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'encrypted.fee'), envelope)
  const car = join(dir, 'outer.car')
  const { rootCid } = await packFile(join(dir, 'encrypted.fee'), car)
  const bytes = new Uint8Array(await readFile(car))
  const { pieceCid } = asPiece(bytes)
  return { car, bytes, envelope, rootCid: rootCid.toString(), pieceCid }
}

/** Encrypt `path` as `put --encrypt` does, returning the staged `encrypted.fee` bytes. */
export async function encryptPath(
  workDir: string,
  path: string,
  sessionKey: Hex,
  grant: string,
  options: { group?: string; groupKeyId?: Hex } = {}
): Promise<Uint8Array> {
  const source = await inspectEncrypted(path)
  const plan = await planEncrypted(source, options.group, 'calibration')
  const staged = await stageEncrypted({
    source,
    plan,
    dir: await mkdtemp(join(workDir, 'stage-')),
    credentials: {
      sessionKey,
      walletAddress: OWNER,
      chainId: CALIBRATION,
      groupKeyId: options.groupKeyId ?? GROUP_KEY,
      grants: [grant],
    },
    dataSets: [],
    group: options.group,
    network: 'calibration',
  })
  return new Uint8Array(await readFile(staged.path))
}

/** Save a managed resource pointing at the mocked provider in `configDir`. */
export function saveManaged(
  configDir: string,
  ref: string,
  kind: 'file' | 'folder',
  upload: Pick<PackedUpload, 'rootCid' | 'pieceCid' | 'bytes'>,
  options: {
    encrypted?: boolean
    name?: string
    payer?: string
    dataSetId?: string
  } = {}
): void {
  const encrypted = options.encrypted ?? true
  const db = openDatabase(configDir)
  saveResource(db, {
    ref,
    kind,
    name: options.name ?? (encrypted ? 'encrypted.fee' : 'plain.txt'),
    ...(encrypted ? { encrypted: true } : {}),
    chainId: CALIBRATION,
    payer: options.payer ?? OWNER,
    pieceCid: upload.pieceCid,
    rootCid: upload.rootCid,
    size: upload.bytes.length,
    copies: [
      {
        providerId: '9',
        dataSetId: options.dataSetId ?? '2',
        pieceId: '0',
        serviceUrl: SP,
      },
    ],
    status: 'active',
    createdAt: '2026-12-06T00:00:00.000Z',
  })
  db.close()
}

/**
 * Rewrite an upload's outer CAR with its blocks in `order` (default: reversed,
 * root last) and return the resulting stored piece.
 */
export async function rearranged(
  upload: Pick<PackedUpload, 'car' | 'rootCid'>,
  order: (blocks: Block[]) => Block[] = (blocks) => [...blocks].reverse()
): Promise<PackedUpload> {
  const blocks: Block[] = []
  for await (const block of dfsBlocks(upload.car, { dups: false })) {
    blocks.push(block)
  }
  const chunks: Uint8Array[] = []
  for await (const chunk of carStream(
    parseCid(upload.rootCid),
    order(blocks)
  )) {
    chunks.push(chunk)
  }
  const piece = asPiece(new Uint8Array(Buffer.concat(chunks)))
  return { car: upload.car, rootCid: upload.rootCid, ...piece }
}

/**
 * MSW handlers serving uploads on `/ipfs/:cid`, optionally `/public/:cid`, and
 * optionally filecoin-api `/get/:cid` redirects.
 */
export function providerHandlers(
  uploads: Pick<PackedUpload, 'car' | 'bytes' | 'rootCid' | 'pieceCid'>[],
  options: {
    seen?: string[]
    ipfs404?: boolean
    includePublic?: boolean
    includeApi?: boolean
    onIpfs?: (cid: string, request: Request) => void
    onPublic?: (cid: string) => void
    onApi?: (cid: string, request: Request) => void
  } = {}
) {
  const {
    seen,
    ipfs404 = false,
    includePublic = false,
    includeApi = true,
  } = options
  const handlers = [
    http.get(`${SP}/ipfs/:cid`, async ({ request, params }) => {
      const cid = String(params.cid)
      if (options.onIpfs) options.onIpfs(cid, request)
      else seen?.push(`ipfs ${cid}`)
      if (ipfs404) return new HttpResponse(null, { status: 404 })
      const upload = uploads.find((u) => u.rootCid === cid)
      if (!upload) return new HttpResponse(null, { status: 404 })
      const chunks: Uint8Array[] = []
      for await (const chunk of carStream(
        parseCid(upload.rootCid),
        dfsBlocks(upload.car)
      )) {
        chunks.push(chunk)
      }
      return new HttpResponse(new Blob(chunks as BlobPart[]), {
        headers: { 'content-type': DFS_CAR_ACCEPT },
      })
    }),
  ]
  if (includePublic) {
    handlers.push(
      http.get(`${SP}/public/:cid`, ({ params }) => {
        const cid = String(params.cid)
        if (options.onPublic) options.onPublic(cid)
        else seen?.push(`public ${cid}`)
        const upload = uploads.find((u) => u.pieceCid === cid)
        if (!upload) return new HttpResponse(null, { status: 404 })
        return new HttpResponse(new Blob([upload.bytes as BlobPart]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      })
    )
  }
  if (includeApi) {
    handlers.push(
      http.get(`${API}/get/:cid`, ({ request, params }) => {
        const cid = String(params.cid)
        if (options.onApi) options.onApi(cid, request)
        else seen?.push(`api ${cid}`)
        if (includePublic) {
          const byPiece = uploads.find((u) => u.pieceCid === cid)
          if (byPiece) return HttpResponse.redirect(`${SP}/public/${cid}`, 302)
          const byRoot = uploads.find((u) => u.rootCid === cid)
          if (byRoot) return HttpResponse.redirect(`${SP}/ipfs/${cid}`, 302)
          return new HttpResponse(null, { status: 404 })
        }
        return HttpResponse.redirect(`${SP}/ipfs/${cid}`, 302)
      })
    )
  }
  return handlers
}

/** Sorted entry names in `dir`, to verify a failed command left nothing behind. */
export async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}
