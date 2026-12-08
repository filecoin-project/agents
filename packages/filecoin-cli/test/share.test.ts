/**
 * Tests `filecoin share` and opening `#v1/` share links in `filecoin get`:
 *
 * - Open and `--restricted` share links from managed refs, bare root CIDs,
 *   managed PieceCIDs (including `/ipfs` 404 fallback to `/public`), and bare
 *   PieceCIDs (including root-last CARs and PieceCID verification).
 * - Custom viewer URL via `--viewer-url` and `FILECOIN_VIEWER_URL`.
 * - Prefix-only downloads (stopping after chunk 0 on multi-chunk uploads) and
 *   forged-header / tampered-chunk-0 refusal.
 * - Round-trip `filecoin share` into `filecoin get <url>` with no session key
 *   (and with a pending login), both open and restricted via
 *   `FILECOIN_ACCESS_KEY`, plus valid and expired Delivery links.
 * - Regression checks that malformed positional share URLs never echo in
 *   errors or stdout, and `FILECOIN_ACCESS_KEY` never echoes in errors,
 *   stdout, or `--debug` stderr.
 *
 * @see ../../../docs/filecoin/encryption.md#share-links-open-one-upload
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, test } from 'node:test'
import { readEnvelopeHeader } from '@filecoin-project/encryption/envelope'
import {
  issueGrant,
  keyAgreementParams,
} from '@filecoin-project/encryption/grant'
import {
  accessKeyText,
  FILECOIN_VIEWER_URL,
  formatShareLink,
  parseShareLink,
} from '@filecoin-project/encryption/share'
import * as Piece from '@filoz/synapse-core/piece'
import { CarWriter } from '@ipld/car'
import { assertContract, invoke } from 'clipact/testing'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { base58btc } from 'multiformats/bases/base58'
import { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { cli } from '../src/cli.ts'
import { formatDisplayPath, safeToEcho } from '../src/errors.ts'
import { openDatabase } from '../src/state/db.ts'
import { saveResource } from '../src/state/resources.ts'
import { DFS_CAR_ACCEPT } from '../src/storage/dag.ts'
import {
  inspectEncrypted,
  planEncrypted,
  stageEncrypted,
} from '../src/storage/encrypt.ts'
import { publishStaged } from '../src/storage/files.ts'
import { type Block, carStream, dfsBlocks } from './dfs-car.ts'
import { openConfig, POSIX_ONLY, packDirectory, packFile } from './helpers.ts'
import { OWNER, OWNER_KEY } from './registry.ts'

const API = 'http://api.test'
const SP = 'http://sp.test/base'
const CALIBRATION = 314159
const NOW = Math.floor(Date.now() / 1000)
const GROUP_KEY: Hex = '0x02ca08cf7e0222c8432adc159232b7eb'
const OTHER_GROUP_KEY: Hex = '0x00112233445566778899aabbccddeeff'
const SESSION_KEY = generatePrivateKey()

const server = setupServer()
let work: string
let cwd: string
let home: string

/** Issue a format 2 Grant for the test session key. */
function makeGrant(
  options: { groupKeyId?: Hex; group?: string; expires?: number } = {}
): Promise<string> {
  const expires = options.expires ?? NOW + 30 * 86_400
  return keyAgreementParams(SESSION_KEY).then((params) =>
    issueGrant({
      owner: privateKeyToAccount(OWNER_KEY),
      groupKeyId: options.groupKeyId ?? GROUP_KEY,
      chainId: CALIBRATION,
      bearer: privateKeyToAccount(SESSION_KEY).address,
      ...params,
      group: options.group,
      expires,
      now: Math.min(NOW, expires - 3600),
    })
  )
}

/** Env with session key and optional Grants. */
function envWith(grant?: string, extra: Record<string, string> = {}) {
  return {
    FILECOIN_CONFIG_DIR: join(work, 'filecoin'),
    FILECOIN_API_URL: API,
    FILECOIN_SESSION_KEY: SESSION_KEY,
    FILECOIN_ROOT_ADDRESS: OWNER,
    ...(grant == null ? {} : { FILECOIN_GRANT: grant }),
    ...extra,
  }
}

/** Env with no credentials (a recipient with only a share link). */
function anonEnv(extra: Record<string, string> = {}) {
  return {
    FILECOIN_CONFIG_DIR: join(work, 'anon-config'),
    FILECOIN_API_URL: API,
    ...extra,
  }
}

/** Run the CLI in process and check the clipact contract. */
async function run(
  args: string[],
  env: Record<string, string>
): Promise<{ json: Record<string, unknown>; stderr: string }> {
  const result = await invoke(cli, args, { env })
  return { json: assertContract(result), stderr: result.stderr }
}

/** An outer CAR of `encrypted.fee`. */
type Outer = {
  car: string
  bytes: Uint8Array
  envelope: Uint8Array
  rootCid: string
  pieceCid: string
}

/** Pack an envelope into the outer single-file CAR `put` uploads. */
async function packOuter(envelope: Uint8Array, name: string): Promise<Outer> {
  const dir = join(work, 'outer', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'encrypted.fee'), envelope)
  const car = join(dir, 'outer.car')
  const { rootCid } = await packFile(join(dir, 'encrypted.fee'), car)
  const bytes = new Uint8Array(await readFile(car))
  const hasher = Piece.hasher()
  hasher.write(bytes)
  return {
    car,
    bytes,
    envelope,
    rootCid: rootCid.toString(),
    pieceCid: hasher.finalize().toString(),
  }
}

/** Encrypt `path` as `put --encrypt` does. */
async function encryptPath(
  path: string,
  grant: string,
  group?: string
): Promise<Uint8Array> {
  const source = await inspectEncrypted(path)
  const plan = await planEncrypted(source, group, 'calibration')
  const staged = await stageEncrypted({
    source,
    plan,
    dir: await mkdtemp(join(work, 'stage-')),
    credentials: {
      sessionKey: SESSION_KEY,
      walletAddress: OWNER,
      chainId: CALIBRATION,
      groupKeyId: GROUP_KEY,
      grants: [grant],
    },
    dataSets: [],
    group,
    network: 'calibration',
  })
  return new Uint8Array(await readFile(staged.path))
}

/** Save a managed resource pointing at the mocked provider. */
function saveManaged(
  ref: string,
  kind: 'file' | 'folder',
  upload: Pick<Outer, 'rootCid' | 'pieceCid' | 'bytes'>,
  encrypted = true
) {
  const db = openDatabase(join(work, 'filecoin'))
  saveResource(db, {
    ref,
    kind,
    name: encrypted ? 'encrypted.fee' : 'plain.txt',
    ...(encrypted ? { encrypted: true } : {}),
    chainId: String(CALIBRATION),
    payer: OWNER,
    pieceCid: upload.pieceCid,
    rootCid: upload.rootCid,
    size: upload.bytes.length,
    copies: [{ providerId: '9', dataSetId: '2', pieceId: '0', serviceURL: SP }],
    status: 'active',
    createdAt: '2026-12-06T00:00:00.000Z',
  })
  db.close()
}

/** Serve uploads on `/ipfs/:cid`, `/public/:cid`, and `/get/:cid` redirects. */
function provider(
  uploads: Pick<Outer, 'car' | 'bytes' | 'rootCid' | 'pieceCid'>[],
  seen: string[] = [],
  options: { ipfs404?: boolean } = {}
) {
  return [
    http.get(`${SP}/ipfs/:cid`, async ({ params }) => {
      seen.push(`ipfs ${params.cid}`)
      if (options.ipfs404) return new HttpResponse(null, { status: 404 })
      const upload = uploads.find((u) => u.rootCid === params.cid)
      if (!upload) return new HttpResponse(null, { status: 404 })
      const chunks: Uint8Array[] = []
      for await (const chunk of carStream(
        CID.parse(upload.rootCid),
        dfsBlocks(upload.car)
      )) {
        chunks.push(chunk)
      }
      return new HttpResponse(new Blob(chunks as BlobPart[]), {
        headers: { 'content-type': DFS_CAR_ACCEPT },
      })
    }),
    http.get(`${SP}/public/:cid`, ({ params }) => {
      seen.push(`public ${params.cid}`)
      const upload = uploads.find((u) => u.pieceCid === params.cid)
      if (!upload) return new HttpResponse(null, { status: 404 })
      return new HttpResponse(new Blob([upload.bytes as BlobPart]), {
        headers: { 'content-type': 'application/octet-stream' },
      })
    }),
    http.get(`${API}/get/:cid`, ({ params }) => {
      const cid = String(params.cid)
      seen.push(`api ${cid}`)
      const byPiece = uploads.find((u) => u.pieceCid === cid)
      if (byPiece) return HttpResponse.redirect(`${SP}/public/${cid}`, 302)
      const byRoot = uploads.find((u) => u.rootCid === cid)
      if (byRoot) return HttpResponse.redirect(`${SP}/ipfs/${cid}`, 302)
      return new HttpResponse(null, { status: 404 })
    }),
  ]
}

/** Rewrite an outer CAR with blocks in another order (such as root last). */
async function reversedPiece(upload: Outer) {
  const blocks: Block[] = []
  for await (const block of dfsBlocks(upload.car)) blocks.push(block)
  blocks.reverse()
  const { writer, out } = CarWriter.create([CID.parse(upload.rootCid)])
  const chunks: Uint8Array[] = []
  const reading = (async () => {
    for await (const chunk of out) chunks.push(chunk)
  })()
  for (const block of blocks) await writer.put(block)
  await writer.close()
  await reading
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  const hasher = Piece.hasher()
  hasher.write(bytes)
  return {
    car: upload.car,
    bytes,
    rootCid: upload.rootCid,
    pieceCid: hasher.finalize().toString(),
  }
}

/** filecoin-pin's golden envelopes, kept by the encryption package. */
const GOLDEN = new URL(
  '../../encryption/test/fixtures/filecoin-pin/',
  import.meta.url
)
/** Deterministic bearer key `T` for the pinned Delivery share links below. */
const DELIVERY_T: Hex =
  '0x1111111111111111111111111111111111111111111111111111111111111111'
/** Keysmith Delivery for golden `report.fee`, signed by OWNER_KEY, expiring 2100-01-01. */
const VALID_DELIVERY = Buffer.from(
  'gwKBqwACAXgocGllY2U6MHgwMDAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYzBkMGUwZgJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUAARIjNEVWZ3iJmqu8zd7v8EVBnn43bnwhO35-fkbMcKXdCG2v8qBQAGGgAEyy8HUIJmvt9fn8UAsAKoeAURvRQIWEFG4rFRPyLaTmCpCj5nufotN6WxiaDbINJrfAZqpw3iQwtyPNjXoMVUE21jqaL_3pC1vdtNb00ujJKVswwhz9DBGwpQV3CJIg9j3GYrT8SmCr4bSAsa9IZXAFjbpwACAXgocGllY2U6MHgwMDAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYzBkMGUwZgJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUAARIjNEVWZ3iJmqu8zd7v8EWEEEsl6vRgALb-zazWeNSuNpRxa5WsfXHGH8qyk1xpW4Esvx3kIN81LBUb5nDp7n-haZb81koux7e7JB3Dea7Bn7JQVMWYRKgZZ4t1WGUilrBlgwc_vmDtje1ByfBFKsJlspRTcwySGjkoVxDIs2lDUPyMd9G0PrG0qWEaRxSlpDM0Im',
  'base64url'
)
/** Keysmith Delivery for golden `report.fee`, signed by OWNER_KEY, expired 2023-11-14. */
const EXPIRED_DELIVERY = Buffer.from(
  'gwKBqwACAXgocGllY2U6MHgwMDAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYzBkMGUwZgJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUAARIjNEVWZ3iJmqu8zd7v8EVBnn43bnwhO35-fkbMcKXdCG2v8qBQAGGgAEyy8HUIJmvt9fn8UAsAKoeAURvRQIWEFbq_j6dyOGQnV5f31np-sraW54scSPk-BOmhuiccFamQeu6gY0xY-kldEgnsf8uxqiT48rPC9Y2XNkpsHTlatSHApQV3CJIg9j3GYrT8SmCr4bSAsaZVPxAFjbpwACAXgocGllY2U6MHgwMDAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYzBkMGUwZgJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUAARIjNEVWZ3iJmqu8zd7v8EWEEEuER2Kpt6C1ygA5Rv-g9A4I-Gga8VUNXB9QzGu5FUC5JAhIpE8-1yC6IY4F7xvRUD9Iib2di9N38mFG-v202chwVMzLgoYlbJ-fdrxlE5Blgw8wU_54cH-unhmlCq7V77SIF3YBbl0bow88Kz1czdCSK-k9l3zHT0fTuzz0iZZswT',
  'base64url'
)

/** List entries in `dir`. */
async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}

let grant: string
let notes: Outer
let secretFile: Outer
let grouped: Outer
let bigUpload: Outer
let goldenReport: Outer
let plainFile: {
  car: string
  bytes: Uint8Array
  rootCid: string
  pieceCid: string
}
let plainFolder: {
  car: string
  bytes: Uint8Array
  rootCid: string
  pieceCid: string
}

before(async () => {
  home = process.cwd()
  work = await mkdtemp(join(tmpdir(), 'filecoin-share-'))
  cwd = join(work, 'cwd')
  await mkdir(cwd)
  cwd = await realpath(cwd)
  process.chdir(cwd)
  server.listen({ onUnhandledFrame: 'error' })

  grant = await makeGrant()
  goldenReport = await packOuter(
    new Uint8Array(await readFile(new URL('report.fee', GOLDEN))),
    'golden-report'
  )

  // Folder upload
  const notesDir = join(work, 'src', 'secret-notes')
  await mkdir(join(notesDir, 'sub'), { recursive: true })
  await writeFile(join(notesDir, 'readme.txt'), 'top secret readme')
  await writeFile(join(notesDir, 'sub', 'plan.txt'), 'secret plan')
  notes = await packOuter(await encryptPath(notesDir, grant), 'notes')
  saveManaged('res_notes', 'folder', notes)

  // Single file upload
  const filePath = join(work, 'src', 'memo.txt')
  await writeFile(filePath, 'private memo content')
  secretFile = await packOuter(await encryptPath(filePath, grant), 'memo')
  saveManaged('res_memo', 'file', secretFile)

  // Group-scoped upload
  const groupFile = join(work, 'src', 'team-doc.txt')
  await writeFile(groupFile, 'team-only content')
  grouped = await packOuter(
    await encryptPath(groupFile, grant, 'team/notes'),
    'grouped'
  )
  saveManaged('res_grouped', 'file', grouped)

  // Multi-chunk (> 2 MiB) encrypted upload so the outer CAR has multiple leaves
  const bigPath = join(work, 'src', 'big.bin')
  await writeFile(bigPath, randomBytes(2_300_000))
  bigUpload = await packOuter(await encryptPath(bigPath, grant), 'big')
  saveManaged('res_big', 'file', bigUpload)

  // Plain (unencrypted) file and folder
  const plainPath = join(work, 'src', 'plain.txt')
  await writeFile(plainPath, 'public plain text')
  const plainCar = join(work, 'outer', 'plain.car')
  const plainPacked = await packFile(plainPath, plainCar)
  const plainBytes = new Uint8Array(await readFile(plainCar))
  const plainHasher = Piece.hasher()
  plainHasher.write(plainBytes)
  plainFile = {
    car: plainCar,
    bytes: plainBytes,
    rootCid: plainPacked.rootCid.toString(),
    pieceCid: plainHasher.finalize().toString(),
  }
  saveManaged('res_plain', 'file', plainFile, false)

  const plainDir = join(work, 'src', 'plain-dir')
  await mkdir(plainDir, { recursive: true })
  await writeFile(join(plainDir, 'a.txt'), 'hello')
  const plainDirCar = join(work, 'outer', 'plain-dir.car')
  const plainDirPacked = await packDirectory(plainDir, plainDirCar)
  const plainDirBytes = new Uint8Array(await readFile(plainDirCar))
  const plainDirHasher = Piece.hasher()
  plainDirHasher.write(plainDirBytes)
  plainFolder = {
    car: plainDirCar,
    bytes: plainDirBytes,
    rootCid: plainDirPacked.rootCid.toString(),
    pieceCid: plainDirHasher.finalize().toString(),
  }
})

afterEach(async () => {
  server.resetHandlers()
  for (const name of await readdir(cwd)) {
    await rm(join(cwd, name), { recursive: true, force: true })
  }
  await rm(join(work, 'anon-config'), { recursive: true, force: true })
})

after(async () => {
  process.chdir(home)
  server.close()
  await rm(work, { recursive: true, force: true })
})

describe('filecoin share', () => {
  test('creates an open share link from a ref and decrypts it in get without a session', async () => {
    const seen: string[] = []
    server.use(...provider([notes], seen))
    const shared = await run(['share', 'res_notes'], envWith(grant))
    const data = shared.json.data as Record<string, unknown>
    assert.ok(data, JSON.stringify(shared.json))
    assert.equal(data.network, 'calibration')
    assert.equal(data.mode, 'open')
    assert.equal(data.rootCid, notes.rootCid)
    assert.equal(data.ref, 'res_notes')
    assert.equal(data.group, undefined)
    assert.equal(data.accessKey, undefined)
    assert.ok(
      String(data.url).startsWith(
        `${FILECOIN_VIEWER_URL}#v1/${notes.rootCid}&d=`
      )
    )
    assert.ok(String(data.url).includes('&k=fak1_'))

    // Recipient has no login and fetches via filecoin-api (never the viewer URL).
    const getSeen: string[] = []
    server.resetHandlers()
    server.use(...provider([notes], getSeen))
    const fetched = await run(['get', String(data.url)], anonEnv())
    const got = fetched.json.data as Record<string, unknown>
    assert.ok(got, JSON.stringify(fetched.json))
    assert.equal(got.kind, 'folder')
    assert.equal(got.encrypted, true)
    assert.equal(got.rootCid, notes.rootCid)
    assert.equal(got.files, 2)
    assert.equal(got.output, join(cwd, notes.rootCid))
    assert.ok(!JSON.stringify(fetched.json).includes('secret-notes'))
    assert.equal(
      await readFile(join(cwd, notes.rootCid, 'readme.txt'), 'utf8'),
      'top secret readme'
    )
    assert.equal(
      await readFile(join(cwd, notes.rootCid, 'sub', 'plan.txt'), 'utf8'),
      'secret plan'
    )
    assert.deepEqual(getSeen, [`api ${notes.rootCid}`, `ipfs ${notes.rootCid}`])
  })

  test('creates a --restricted share link and decrypts it with FILECOIN_ACCESS_KEY', async () => {
    server.use(...provider([secretFile]))
    const shared = await run(
      ['share', 'res_memo', '--restricted'],
      envWith(grant)
    )
    const data = shared.json.data as Record<string, unknown>
    assert.ok(data, JSON.stringify(shared.json))
    assert.equal(data.mode, 'restricted')
    assert.equal(data.rootCid, secretFile.rootCid)
    assert.ok(!String(data.url).includes('&k='))
    assert.ok(String(data.accessKey).startsWith('fak1_'))

    // Explicit --output keeps the original name out of output.
    const out = join(cwd, 'restored.txt')
    const fetched = await run(
      ['get', String(data.url), '--output', out],
      anonEnv({ FILECOIN_ACCESS_KEY: String(data.accessKey) })
    )
    const got = fetched.json.data as Record<string, unknown>
    assert.ok(got, JSON.stringify(fetched.json))
    assert.equal(got.kind, 'file')
    assert.equal(got.encrypted, true)
    assert.equal(got.output, out)
    assert.ok(!JSON.stringify(fetched.json).includes('memo.txt'))
    assert.equal(await readFile(out, 'utf8'), 'private memo content')
  })

  test('respects FILECOIN_VIEWER_URL and --viewer-url override', async () => {
    server.use(...provider([secretFile]))
    const fromEnv = await run(
      ['share', 'res_memo'],
      envWith(grant, { FILECOIN_VIEWER_URL: 'https://viewer.filecoin.cloud/' })
    )
    assert.ok(
      String((fromEnv.json.data as { url: string }).url).startsWith(
        `https://viewer.filecoin.cloud/#v1/${secretFile.rootCid}&d=`
      )
    )

    const fromFlag = await run(
      ['share', 'res_memo', '--viewer-url', 'https://custom.viewer/app'],
      envWith(grant, { FILECOIN_VIEWER_URL: 'https://viewer.filecoin.cloud/' })
    )
    assert.ok(
      String((fromFlag.json.data as { url: string }).url).startsWith(
        `https://custom.viewer/app#v1/${secretFile.rootCid}&d=`
      )
    )

    const bad = await run(
      ['share', 'res_memo', '--viewer-url', 'javascript:alert(1)'],
      envWith(grant)
    )
    assert.equal((bad.json.error as { code: string }).code, 'invalid_input')

    // Non-loopback http: is refused; loopback http: is allowed for local dev.
    const plainHttp = await run(
      ['share', 'res_memo', '--viewer-url', 'http://viewer.example/'],
      envWith(grant)
    )
    assert.equal(
      (plainHttp.json.error as { code: string }).code,
      'invalid_input'
    )

    const loopback = await run(
      ['share', 'res_memo', '--viewer-url', 'http://localhost:8787/'],
      envWith(grant)
    )
    assert.ok(
      String((loopback.json.data as { url: string }).url).startsWith(
        `http://localhost:8787/#v1/${secretFile.rootCid}&d=`
      )
    )

    const subdomainLoopback = await run(
      [
        'share',
        'res_memo',
        '--viewer-url',
        `http://${secretFile.rootCid}.localhost:4173/_fp/share`,
      ],
      envWith(grant)
    )
    assert.ok(
      String((subdomainLoopback.json.data as { url: string }).url).startsWith(
        `http://${secretFile.rootCid}.localhost:4173/_fp/share#v1/${secretFile.rootCid}&d=`
      )
    )

    // Spaces in viewer URLs are percent-encoded for both --viewer-url and FILECOIN_VIEWER_URL.
    const spacedFlag = await run(
      ['share', 'res_memo', '--viewer-url', 'https://viewer.example/my folder'],
      envWith(grant)
    )
    assert.ok(
      String((spacedFlag.json.data as { url: string }).url).startsWith(
        `https://viewer.example/my%20folder#v1/${secretFile.rootCid}&d=`
      )
    )
    const spacedEnv = await run(
      ['share', 'res_memo'],
      envWith(grant, {
        FILECOIN_VIEWER_URL: 'https://viewer.example/my folder',
      })
    )
    assert.ok(
      String((spacedEnv.json.data as { url: string }).url).startsWith(
        `https://viewer.example/my%20folder#v1/${secretFile.rootCid}&d=`
      )
    )
  })

  test('shares a bare encrypted root CID through filecoin-api', async () => {
    const seen: string[] = []
    server.use(...provider([secretFile], seen))
    // Use a separate config dir so secretFile is not in local state.db.
    const env = {
      ...envWith(grant),
      FILECOIN_CONFIG_DIR: join(work, 'bare-config'),
    }
    const shared = await run(['share', secretFile.rootCid], env)
    const data = shared.json.data as Record<string, unknown>
    assert.ok(data, JSON.stringify(shared.json))
    assert.equal(data.ref, undefined)
    assert.equal(data.rootCid, secretFile.rootCid)
    assert.deepEqual(seen, [
      `api ${secretFile.rootCid}`,
      `ipfs ${secretFile.rootCid}`,
    ])
  })

  test('falls back to /public/<pieceCid> when Curio has not indexed /ipfs yet (including CIDv0)', async () => {
    const seen: string[] = []
    server.use(...provider([notes, bigUpload], seen, { ipfs404: true }))
    const shared = await run(['share', 'res_notes'], envWith(grant))
    const data = shared.json.data as Record<string, unknown>
    assert.ok(data, JSON.stringify(shared.json))
    assert.equal(data.rootCid, notes.rootCid)
    assert.deepEqual(seen, [
      `ipfs ${notes.rootCid}`,
      `public ${notes.pieceCid}`,
    ])

    // Equivalent CIDv0 of a managed dag-pb CIDv1 root also hits the /public fallback.
    seen.length = 0
    const cidV0 = CID.parse(bigUpload.rootCid).toV0().toString()
    const viaV0 = await run(['share', cidV0], envWith(grant))
    const v0Data = viaV0.json.data as Record<string, unknown>
    assert.ok(v0Data, JSON.stringify(viaV0.json))
    assert.equal(v0Data.rootCid, bigUpload.rootCid)
    assert.equal(v0Data.ref, 'res_big')
    assert.deepEqual(seen, [
      `ipfs ${bigUpload.rootCid}`,
      `public ${bigUpload.pieceCid}`,
    ])

    // Verify the link minted from the /public fallback decrypts cleanly.
    server.resetHandlers()
    server.use(...provider([notes]))
    const got = await run(['get', String(data.url)], anonEnv())
    assert.equal((got.json.data as { encrypted: boolean }).encrypted, true)
  })

  test('shares a managed PieceCID (DFS and root-last) and a bare PieceCID (root-last)', async () => {
    // 1. Managed PieceCID (DFS CAR)
    const seen: string[] = []
    server.use(...provider([secretFile], seen))
    const managed = await run(['share', secretFile.pieceCid], envWith(grant))
    assert.equal(
      (managed.json.data as { rootCid: string }).rootCid,
      secretFile.rootCid
    )
    assert.deepEqual(seen, [`public ${secretFile.pieceCid}`])

    // 2. Managed PieceCID with blocks in root-last order (multi-block bigUpload):
    // 1 prefix attempt + 1 disk download (never 3), and stages in config dir even
    // when cwd is read-only.
    const flipped = await reversedPiece(bigUpload)
    saveManaged('res_flipped', 'file', flipped)
    const flippedSeen: string[] = []
    server.resetHandlers()
    server.use(...provider([flipped], flippedSeen))
    if (POSIX_ONLY) await chmod(cwd, 0o555)
    try {
      const managedFlipped = await run(
        ['share', flipped.pieceCid],
        envWith(grant)
      )
      assert.equal(
        (managedFlipped.json.data as { rootCid: string }).rootCid,
        bigUpload.rootCid
      )
      assert.equal(
        (managedFlipped.json.data as { ref: string }).ref,
        'res_flipped'
      )
      assert.deepEqual(flippedSeen, [
        `public ${flipped.pieceCid}`,
        `public ${flipped.pieceCid}`,
      ])
    } finally {
      if (POSIX_ONLY) await chmod(cwd, 0o755)
    }

    // 3. Bare PieceCID with blocks in root-last order (also with read-only cwd)
    const bareSeen: string[] = []
    server.resetHandlers()
    server.use(...provider([flipped], bareSeen))
    const env = {
      ...envWith(grant),
      FILECOIN_CONFIG_DIR: join(work, 'bare-piece-config'),
    }
    if (POSIX_ONLY) await chmod(cwd, 0o555)
    try {
      const bare = await run(['share', flipped.pieceCid], env)
      const data = bare.json.data as Record<string, unknown>
      assert.ok(data, JSON.stringify(bare.json))
      assert.equal(data.rootCid, bigUpload.rootCid)
      assert.equal(data.ref, undefined)
    } finally {
      if (POSIX_ONLY) await chmod(cwd, 0o755)
    }
  })

  test('rejects a bare PieceCID whose downloaded bytes do not match the PieceCID', async () => {
    // Serve memo's valid CAR under notes's PieceCID: PieceCID check must refuse it.
    server.use(
      http.get(`${API}/get/:cid`, ({ params }) =>
        HttpResponse.redirect(`${SP}/public/${params.cid}`, 302)
      ),
      http.get(
        `${SP}/public/:cid`,
        () =>
          new HttpResponse(new Blob([secretFile.bytes as BlobPart]), {
            headers: { 'content-type': 'application/octet-stream' },
          })
      )
    )
    const env = {
      ...envWith(grant),
      FILECOIN_CONFIG_DIR: join(work, 'bad-piece-config'),
    }
    const result = await run(['share', notes.pieceCid], env)
    assert.equal(
      (result.json.error as { code: string }).code,
      'verification_failed'
    )
  })

  test('stops reading a multi-chunk upload after verifying the prefix and chunk 0', async () => {
    const blocks: Block[] = []
    for await (const block of dfsBlocks(bigUpload.car)) blocks.push(block)
    assert.ok(blocks.length >= 4, `expected >= 4 blocks, got ${blocks.length}`)
    let blocksSent = 0
    server.use(
      http.get(`${SP}/ipfs/:cid`, () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const { writer, out } = CarWriter.create([
              CID.parse(bigUpload.rootCid),
            ])
            const pumping = (async () => {
              for await (const chunk of out) {
                try {
                  controller.enqueue(chunk)
                } catch {
                  return
                }
              }
              try {
                controller.close()
              } catch {
                // Cancelled after prefix verified.
              }
            })()
            for (const block of blocks) {
              if (blocksSent >= 2) {
                // Pause briefly so the client's abort after block 2 arrives.
                await new Promise((r) => setTimeout(r, 40))
              }
              blocksSent++
              await writer.put(block)
            }
            await writer.close()
            await pumping
          },
        })
        return new HttpResponse(body, {
          headers: { 'content-type': DFS_CAR_ACCEPT },
        })
      })
    )
    const result = await run(['share', 'res_big'], envWith(grant))
    assert.ok(result.json.data, JSON.stringify(result.json))
    assert.ok(
      blocksSent < blocks.length,
      `expected prefix stop before all ${blocks.length} blocks, sent ${blocksSent}`
    )
  })

  test('refuses a forged header / tampered chunk 0 before minting a share', async () => {
    // Flip a ciphertext byte inside chunk 0 while leaving the public header intact.
    const header = await readEnvelopeHeader(secretFile.envelope)
    assert.ok(header)
    const tampered = new Uint8Array(secretFile.envelope)
    const idx = header.headerLength + 4
    tampered[idx] = (tampered[idx] ?? 0) ^ 0xff
    const forged = await packOuter(tampered, 'forged')
    server.use(...provider([forged]))
    const result = await run(['share', forged.rootCid], envWith(grant))
    const error = result.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(error.code, 'decrypt_failed', JSON.stringify(result.json))
    assert.equal(error.details.reason, 'wrong-key-or-modified')
  })

  test('checks auth, Grants, group coverage, and plain uploads cleanly', async () => {
    const seen: string[] = []
    server.use(...provider([notes, grouped, plainFile, plainFolder], seen))

    // No session key -> auth_required before downloading
    const noAuth = await run(['share', 'res_notes'], anonEnv())
    assert.equal((noAuth.json.error as { code: string }).code, 'auth_required')
    assert.deepEqual(seen, [])

    // No Grant -> grant_required before downloading (saved session step names share)
    const noGrant = await run(['share', 'res_notes'], envWith())
    assert.equal(
      (noGrant.json.error as { code: string }).code,
      'grant_required'
    )
    assert.deepEqual(seen, [])

    // Expired saved Grant -> grant_required step runs filecoin share again
    const expiredGrant = await makeGrant({ expires: NOW - 60 })
    const savedConfig = openConfig(join(work, 'expired-share-config'))
    savedConfig.set('sessions.calibration', {
      privateKey: SESSION_KEY,
      address: privateKeyToAccount(SESSION_KEY).address,
      rootAddress: OWNER,
      scopes: ['addPieces'],
      fromBlock: '0',
      groupKeyId: GROUP_KEY,
      grants: [
        {
          text: expiredGrant,
          node: 'groupKey',
          expiresAt: new Date((NOW - 60) * 1000).toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
    })
    const expiredSaved = await run(['share', notes.rootCid], {
      FILECOIN_CONFIG_DIR: join(work, 'expired-share-config'),
      FILECOIN_API_URL: API,
    })
    assert.equal(
      (expiredSaved.json.error as { code: string }).code,
      'grant_required'
    )
    const expiredNext = expiredSaved.json.next as {
      command?: string
      description: string
    }[]
    assert.equal(
      expiredNext[0]?.command,
      'filecoin login --network calibration --encrypt'
    )
    assert.match(expiredNext[0]?.description ?? '', /filecoin share/)
    assert.deepEqual(seen, [])

    // Plain managed ref -> decrypt_failed (not-encrypted) before downloading
    const plainManaged = await run(['share', 'res_plain'], envWith(grant))
    assert.equal(
      (plainManaged.json.error as { code: string; details: { reason: string } })
        .details.reason,
      'not-encrypted'
    )
    assert.deepEqual(seen, [])

    // Plain bare file root CID -> decrypt_failed (not-encrypted)
    const bareEnv = {
      ...envWith(grant),
      FILECOIN_CONFIG_DIR: join(work, 'bare-plain-config'),
    }
    const plainBareFile = await run(['share', plainFile.rootCid], bareEnv)
    assert.equal(
      (
        plainBareFile.json.error as {
          code: string
          details: { reason: string }
        }
      ).details.reason,
      'not-encrypted'
    )

    // Plain bare folder CID -> decrypt_failed (not-encrypted)
    const plainBareFolder = await run(['share', plainFolder.rootCid], bareEnv)
    assert.equal(
      (
        plainBareFolder.json.error as {
          code: string
          details: { reason: string }
        }
      ).details.reason,
      'not-encrypted'
    )

    // Plain bare folder PieceCID -> decrypt_failed (not-encrypted), not verification_failed
    const plainBarePiece = await run(['share', plainFolder.pieceCid], bareEnv)
    const plainPieceErr = plainBarePiece.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(plainPieceErr.code, 'decrypt_failed')
    assert.equal(plainPieceErr.details.reason, 'not-encrypted')

    // Malformed res_ target carrying a URL/key -> not_found without echoing it
    const badKey = accessKeyText(generatePrivateKey())
    const badRef = await run(
      [
        'share',
        `res_https://viewer.filecoin.cloud/#v1/${notes.rootCid}&k=${badKey}`,
      ],
      envWith(grant)
    )
    assert.equal((badRef.json.error as { code: string }).code, 'not_found')
    assert.ok(!JSON.stringify(badRef.json).includes(badKey))

    // Matching group Grant -> succeeds and reports `group` in output
    const teamGrant = await makeGrant({ group: 'team' })
    const okGroup = await run(['share', 'res_grouped'], envWith(teamGrant))
    assert.equal((okGroup.json.data as { group?: string }).group, 'team/notes')

    // Wrong group Grant -> grant_required (no-grant-for-group) naming the group
    const otherGroup = await makeGrant({ group: 'other' })
    const wrongGroup = await run(['share', 'res_grouped'], envWith(otherGroup))
    const wrongGroupErr = wrongGroup.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(wrongGroupErr.code, 'grant_required')
    assert.equal(wrongGroupErr.details.reason, 'no-grant-for-group')
    const wrongGroupNext = wrongGroup.json.next as { description: string }[]
    assert.match(wrongGroupNext[0]?.description ?? '', /team\/notes/)

    // Other group key -> decrypt_failed (not-owner)
    const otherKey = await makeGrant({ groupKeyId: OTHER_GROUP_KEY })
    const wrongKey = await run(['share', 'res_notes'], envWith(otherKey))
    assert.equal(
      (wrongKey.json.error as { code: string; details: { reason: string } })
        .details.reason,
      'not-owner'
    )
  })
})

describe('filecoin get <share-link>', () => {
  test('opens a share link even when a pending login is saved in config.json', async () => {
    server.use(...provider([secretFile]))
    const shared = await run(['share', 'res_memo'], envWith(grant))
    const url = (shared.json.data as { url: string }).url

    // Save a pending session in the recipient's config directory.
    const pendingDir = join(work, 'pending-config')
    const config = openConfig(pendingDir)
    config.set('sessions.calibration', {
      privateKey: generatePrivateKey(),
      address: '0x2222222222222222222222222222222222222222',
      scopes: ['addPieces'],
      name: 'filecoin-cli',
      fromBlock: '1',
      createdAt: new Date(0).toISOString(),
    })

    const out = join(cwd, 'from-pending.txt')
    const fetched = await run(['get', url, '--output', out], {
      FILECOIN_CONFIG_DIR: pendingDir,
      FILECOIN_API_URL: API,
    })
    assert.ok(fetched.json.data, JSON.stringify(fetched.json))
    assert.equal(await readFile(out, 'utf8'), 'private memo content')
  })

  test('opens a valid Delivery link and rejects an expired Delivery before downloading', async () => {
    const seen: string[] = []
    server.use(...provider([goldenReport], seen))

    const validLink = formatShareLink(
      FILECOIN_VIEWER_URL,
      CID.parse(goldenReport.rootCid),
      VALID_DELIVERY,
      DELIVERY_T
    )
    const out = join(cwd, 'delivery-report')
    const ok = await run(['get', validLink, '--output', out], anonEnv())
    assert.ok(ok.json.data, JSON.stringify(ok.json))
    assert.equal((ok.json.data as { encrypted: boolean }).encrypted, true)

    seen.length = 0
    const expiredLink = formatShareLink(
      FILECOIN_VIEWER_URL,
      CID.parse(goldenReport.rootCid),
      EXPIRED_DELIVERY,
      DELIVERY_T
    )
    const fail = await run(['get', expiredLink], anonEnv())
    const err = fail.json.error as { code: string; details: { reason: string } }
    assert.equal(err.code, 'decrypt_failed', JSON.stringify(fail.json))
    assert.equal(err.details.reason, 'share-expired')
    assert.deepEqual(seen, [])
    assert.deepEqual(await entries(cwd), ['delivery-report'])
  })

  test('rejects missing/wrong Access key, format 1, tampered, mismatched, and --no-decrypt', async () => {
    const seen: string[] = []
    server.use(...provider([secretFile, notes], seen))
    const shared = await run(
      ['share', 'res_memo', '--restricted'],
      envWith(grant)
    )
    const restrictedUrl = (shared.json.data as { url: string }).url
    const realKey = (shared.json.data as { accessKey: string }).accessKey
    seen.length = 0

    // Missing Access key -> decrypt_failed (needs-access-key) before download
    const missing = await run(['get', restrictedUrl], anonEnv())
    const missingErr = missing.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(missingErr.code, 'decrypt_failed')
    assert.equal(missingErr.details.reason, 'needs-access-key')
    assert.deepEqual(seen, [])

    // Wrong Access key -> decrypt_failed (wrong-access-key) before download, key hidden even with --debug
    const wrongKey = accessKeyText(generatePrivateKey())
    const wrong = await run(
      ['get', restrictedUrl, '--debug'],
      anonEnv({ FILECOIN_ACCESS_KEY: wrongKey })
    )
    const wrongErr = wrong.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(wrongErr.code, 'decrypt_failed')
    assert.equal(wrongErr.details.reason, 'wrong-access-key')
    assert.deepEqual(seen, [])
    assert.ok(!JSON.stringify(wrong.json).includes(wrongKey))
    assert.ok(!wrong.stderr.includes(wrongKey))

    // --access-key flag is rejected as a secret and never echoed
    const asFlag = await run(
      ['get', restrictedUrl, '--access-key', realKey],
      anonEnv()
    )
    assert.equal((asFlag.json.error as { code: string }).code, 'invalid_input')
    assert.ok(!JSON.stringify(asFlag.json).includes(realKey))

    // --no-decrypt refused on a share link
    const noDecrypt = await run(
      ['get', restrictedUrl, '--no-decrypt'],
      anonEnv({ FILECOIN_ACCESS_KEY: realKey })
    )
    assert.equal(
      (noDecrypt.json.error as { code: string }).code,
      'invalid_input'
    )
    assert.ok(!JSON.stringify(noDecrypt.json).includes(restrictedUrl))

    // Format 1 share link (CBOR map { 0: 1 }) -> decrypt_failed (format-1) before download
    const format1Link = formatShareLink(
      FILECOIN_VIEWER_URL,
      CID.parse(secretFile.rootCid),
      new Uint8Array([0xa1, 0x00, 0x01]),
      generatePrivateKey()
    )
    const f1 = await run(['get', format1Link], anonEnv())
    const f1Err = f1.json.error as { code: string; details: { reason: string } }
    assert.equal(f1Err.code, 'decrypt_failed')
    assert.equal(f1Err.details.reason, 'format-1')
    assert.deepEqual(seen, [])

    // Tampered payload -> decrypt_failed (damaged-link) before download
    const damagedLink = formatShareLink(
      FILECOIN_VIEWER_URL,
      CID.parse(secretFile.rootCid),
      new Uint8Array([0x01, 0x02, 0x03]),
      generatePrivateKey()
    )
    const damaged = await run(['get', damagedLink], anonEnv())
    const damagedErr = damaged.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(damagedErr.code, 'decrypt_failed')
    assert.equal(damagedErr.details.reason, 'damaged-link')
    assert.deepEqual(seen, [])

    // Share payload for secretFile pointed at notes's rootCid -> other-upload
    const parsedMemo = parseShareLink(restrictedUrl)
    const mismatchedLink = formatShareLink(
      FILECOIN_VIEWER_URL,
      CID.parse(notes.rootCid),
      parsedMemo.payload
    )
    const mismatched = await run(
      ['get', mismatchedLink],
      anonEnv({ FILECOIN_ACCESS_KEY: realKey })
    )
    const misErr = mismatched.json.error as {
      code: string
      details: { reason: string }
    }
    assert.equal(misErr.code, 'decrypt_failed', JSON.stringify(mismatched.json))
    assert.equal(misErr.details.reason, 'other-upload')
    assert.deepEqual(await entries(cwd), [])
  })

  test('never echoes malformed share URLs or fragments in errors, or FILECOIN_ACCESS_KEY in errors or --debug stderr', async () => {
    const secretKey = accessKeyText(generatePrivateKey())
    const secretPayload = 'd=SUPERSECRET_PAYLOAD_12345'
    const cases = [
      // Malformed CID with open key in fragment
      `https://viewer.filecoin.cloud/#v1/not-a-cid&${secretPayload}&k=${secretKey}`,
      // Fragment '#' accidentally stripped
      `https://viewer.filecoin.cloud/v1/${secretFile.rootCid}&${secretPayload}&k=${secretKey}`,
      // Unknown viewer URL with secret fragment
      `https://example.com/#v2/${secretFile.rootCid}&k=${secretKey}`,
      // Bare Access key pasted as target
      secretKey,
      // Bare Grant pasted as target
      grant,
      // Malformed path-like URL with no scheme or '#'
      `viewer.filecoin.cloud/v1/${secretFile.rootCid}?secret=${secretKey}`,
    ]
    for (const bad of cases) {
      const result = await run(['get', bad], anonEnv())
      assert.ok(result.json.error, `expected error for ${bad}`)
      const serialized = JSON.stringify(result.json)
      assert.ok(!serialized.includes(secretKey), `leaked key for ${bad}`)
      assert.ok(
        !serialized.includes('SUPERSECRET_PAYLOAD_12345'),
        `leaked payload for ${bad}`
      )
      assert.ok(!serialized.includes(grant), `leaked grant for ${bad}`)
    }

    // Malformed FILECOIN_ACCESS_KEY never echoed in error or --debug stderr
    server.use(...provider([secretFile]))
    const shared = await run(
      ['share', 'res_memo', '--restricted'],
      envWith(grant)
    )
    const restrictedUrl = (shared.json.data as { url: string }).url
    const badEnvKey = 'fak1_MALFORMED_SECRET_VALUE_999'
    const res = await run(
      ['get', restrictedUrl, '--debug'],
      anonEnv({ FILECOIN_ACCESS_KEY: badEnvKey })
    )
    assert.equal((res.json.error as { code: string }).code, 'invalid_input')
    assert.ok(!JSON.stringify(res.json).includes(badEnvKey))
    assert.ok(!res.stderr.includes(badEnvKey))
  })

  test('share link download leaves no partial output on tampered ciphertext', async () => {
    server.use(...provider([secretFile]))
    const shared = await run(['share', 'res_memo'], envWith(grant))
    const url = (shared.json.data as { url: string }).url

    // Serve a CAR whose root CID matches secretFile, with a truncated body.
    server.resetHandlers()
    server.use(
      http.get(`${API}/get/:cid`, ({ params }) =>
        HttpResponse.redirect(`${SP}/ipfs/${params.cid}`, 302)
      ),
      http.get(`${SP}/ipfs/:cid`, async () => {
        const chunks: Uint8Array[] = []
        for await (const chunk of carStream(
          CID.parse(secretFile.rootCid),
          dfsBlocks(secretFile.car)
        )) {
          chunks.push(chunk)
        }
        const full = new Uint8Array(
          await new Blob(chunks as BlobPart[]).arrayBuffer()
        )
        return new HttpResponse(
          new Blob([full.subarray(0, Math.floor(full.length / 2))]),
          { headers: { 'content-type': DFS_CAR_ACCEPT } }
        )
      })
    )
    const failed = await run(['get', url], anonEnv())
    assert.equal(
      (failed.json.error as { code: string }).code,
      'verification_failed'
    )
    assert.deepEqual(await entries(cwd), [])
  })

  test('share link 404 distinguishes redirected Curio indexing from filecoin-api miss', async () => {
    server.use(...provider([secretFile]))
    const shared = await run(['share', 'res_memo'], envWith(grant))
    const url = (shared.json.data as { url: string }).url

    // Case 1: filecoin-api itself returns 404 -> non-retryable, suggests other network.
    server.resetHandlers()
    server.use(
      http.get(`${API}/get/:cid`, () => new HttpResponse(null, { status: 404 }))
    )
    const missing = await run(['get', url], anonEnv())
    const missErr = missing.json.error as {
      code: string
      retryable: boolean
    }
    assert.equal(missErr.code, 'not_found', JSON.stringify(missing.json))
    assert.equal(missErr.retryable, false)
    const missNext = missing.json.next as { description: string }[]
    assert.equal(missNext.length, 1)
    assert.match(missNext[0]?.description ?? '', /--network mainnet/)
    assert.ok(!JSON.stringify(missing.json).includes(url))

    // Case 1b: proxy redirect to canonical filecoin-api 404 (not /ipfs/) -> non-retryable.
    server.resetHandlers()
    server.use(
      http.get(`${API}/get/:cid`, ({ params }) =>
        HttpResponse.redirect(`${API}/v2/get/${params.cid}`, 302)
      ),
      http.get(
        `${API}/v2/get/:cid`,
        () => new HttpResponse(null, { status: 404 })
      )
    )
    const proxyMiss = await run(['get', url], anonEnv())
    const proxyErr = proxyMiss.json.error as {
      code: string
      retryable: boolean
    }
    assert.equal(proxyErr.code, 'not_found', JSON.stringify(proxyMiss.json))
    assert.equal(proxyErr.retryable, false)

    // Case 2: filecoin-api redirects to Curio /ipfs, which returns 404 -> retryable with 60s delay.
    server.resetHandlers()
    server.use(
      http.get(`${API}/get/:cid`, ({ params }) =>
        HttpResponse.redirect(`${SP}/ipfs/${params.cid}`, 302)
      ),
      http.get(`${SP}/ipfs/:cid`, () => new HttpResponse(null, { status: 404 }))
    )
    const unindexed = await run(['get', url], anonEnv())
    const unindexedErr = unindexed.json.error as {
      code: string
      retryable: boolean
      retryAfterSeconds?: number
    }
    assert.equal(unindexedErr.code, 'not_found', JSON.stringify(unindexed.json))
    assert.equal(unindexedErr.retryable, true)
    assert.equal(unindexedErr.retryAfterSeconds, 60)
    const idxNext = unindexed.json.next as { description: string }[]
    assert.equal(idxNext.length, 1)
    assert.match(idxNext[0]?.description ?? '', /index \/ipfs/)
    assert.ok(!JSON.stringify(unindexed.json).includes(url))
  })

  test('defaults share link output to ./<rootCid>, never writing sender-chosen names into cwd', async () => {
    const planted = join(work, 'src', 'CLAUDE.md')
    await writeFile(planted, '# untrusted instructions')
    const plantedUpload = await packOuter(
      await encryptPath(planted, grant),
      'planted-claude'
    )
    saveManaged('res_planted', 'file', plantedUpload)
    server.use(...provider([plantedUpload]))

    const shared = await run(['share', 'res_planted'], envWith(grant))
    const shareUrl = (shared.json.data as { url: string }).url

    // Without --output, writes ./<rootCid> and never writes ./CLAUDE.md.
    const fetched = await run(['get', shareUrl], anonEnv())
    const data = fetched.json.data as { output: string }
    assert.ok(data, JSON.stringify(fetched.json))
    assert.equal(data.output, join(cwd, plantedUpload.rootCid))
    assert.deepEqual(await entries(cwd), [plantedUpload.rootCid])
    assert.ok(!JSON.stringify(fetched.json).includes('CLAUDE.md'))

    // Re-running fails fast with output_exists before downloading.
    const collision = await run(['get', shareUrl], anonEnv())
    assert.equal(
      (collision.json.error as { code: string }).code,
      'output_exists',
      JSON.stringify(collision.json)
    )
    assert.equal(
      await readFile(join(cwd, plantedUpload.rootCid), 'utf8'),
      '# untrusted instructions'
    )

    // With explicit --output, writes the chosen destination.
    const explicit = join(cwd, 'reviewed.md')
    const allowed = await run(
      ['get', shareUrl, '--output', explicit],
      anonEnv()
    )
    assert.ok(allowed.json.data, JSON.stringify(allowed.json))
    assert.equal(await readFile(explicit, 'utf8'), '# untrusted instructions')
  })

  test('open link with mismatched embedded key advises recopying link, not FILECOIN_ACCESS_KEY', async () => {
    server.use(...provider([secretFile]))
    const shared = await run(
      ['share', 'res_memo', '--restricted'],
      envWith(grant)
    )
    const parsed = parseShareLink((shared.json.data as { url: string }).url)
    const badOpenLink = formatShareLink(
      FILECOIN_VIEWER_URL,
      parsed.rootCid,
      parsed.payload,
      generatePrivateKey()
    )
    const fail = await run(['get', badOpenLink], anonEnv())
    const err = fail.json.error as { code: string; details: { reason: string } }
    assert.equal(err.code, 'decrypt_failed', JSON.stringify(fail.json))
    assert.equal(err.details.reason, 'wrong-access-key')
    const next = fail.json.next as { description: string }[]
    assert.ok(next.length > 0)
    assert.ok(!next[0]?.description.includes('FILECOIN_ACCESS_KEY'))
    assert.match(next[0]?.description ?? '', /Copy the share link/)
  })

  test('share on a UnixFS symlink root returns decrypt_failed (not-encrypted) under strict contract', async () => {
    // PBNode { Data: UnixFS { Type: Symlink (4), Data: "a" } }
    const symlinkBlock = new Uint8Array([
      0x0a, 0x05, 0x08, 0x04, 0x12, 0x01, 0x61,
    ])
    const symlinkCid = CID.createV1(0x70, await sha256.digest(symlinkBlock))
    const { writer, out } = CarWriter.create([symlinkCid])
    const chunks: Uint8Array[] = []
    const reading = (async () => {
      for await (const chunk of out) chunks.push(chunk)
    })()
    await writer.put({ cid: symlinkCid, bytes: symlinkBlock })
    await writer.close()
    await reading
    const carBytes = new Uint8Array(
      await new Blob(chunks as BlobPart[]).arrayBuffer()
    )
    const hasher = Piece.hasher()
    hasher.write(carBytes)
    const symlinkPieceCid = hasher.finalize().toString()

    server.use(
      http.get(`${API}/get/:cid`, ({ params }) => {
        const cid = String(params.cid)
        if (cid === symlinkPieceCid) {
          return HttpResponse.redirect(`${SP}/public/${cid}`, 302)
        }
        return HttpResponse.redirect(`${SP}/ipfs/${cid}`, 302)
      }),
      http.get(`${SP}/ipfs/:cid`, () => {
        return new HttpResponse(new Blob([carBytes]), {
          headers: { 'content-type': DFS_CAR_ACCEPT },
        })
      }),
      http.get(`${SP}/public/:pieceCid`, () => {
        return new HttpResponse(new Blob([carBytes]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      })
    )

    for (const target of [symlinkCid.toString(), symlinkPieceCid]) {
      const result = await invoke(cli, ['share', target], {
        env: envWith(grant),
        strict: true,
      })
      const json = assertContract(result)
      const err = json.error as { code: string; details: { reason: string } }
      assert.equal(err.code, 'decrypt_failed', JSON.stringify(json))
      assert.equal(err.details.reason, 'not-encrypted')
    }
  })

  test('publishStaged atomically prevents concurrent overwrites and refuses an empty folder', async () => {
    const dest = join(cwd, 'raced.txt')
    const srcA = join(cwd, 'staged-a.tmp')
    const srcB = join(cwd, 'staged-b.tmp')
    await writeFile(srcA, 'winner-A')
    await writeFile(srcB, 'winner-B')

    const results = await Promise.allSettled([
      publishStaged(srcA, dest, { kind: 'file' }),
      publishStaged(srcB, dest, { kind: 'file' }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    const err = (rejected[0] as PromiseRejectedResult).reason as {
      code?: string
    }
    assert.equal(err.code, 'output_exists')
    const content = await readFile(dest, 'utf8')
    assert.ok(content === 'winner-A' || content === 'winner-B')

    // ENOTSUP from link (e.g. FAT/exFAT volumes) falls back to claimOutput + rename.
    const fatSrc = join(cwd, 'staged-fat.tmp')
    const fatDest = join(cwd, 'fat-dest.txt')
    await writeFile(fatSrc, 'fat-volume-data')
    await publishStaged(fatSrc, fatDest, {
      kind: 'file',
      link: () =>
        Promise.reject(
          Object.assign(new Error('operation not supported'), {
            code: 'ENOTSUP',
          })
        ),
    })
    assert.equal(await readFile(fatDest, 'utf8'), 'fat-volume-data')

    // Publishing a folder never replaces an existing empty folder.
    const stagedDir = join(cwd, 'staged-dir')
    await mkdir(stagedDir)
    await writeFile(join(stagedDir, 'inside.txt'), 'staged')
    const emptyDest = join(cwd, 'empty-dest')
    await mkdir(emptyDest)
    await assert.rejects(
      () => publishStaged(stagedDir, emptyDest, { kind: 'folder' }),
      (error: unknown) => (error as { code?: string }).code === 'output_exists'
    )
    assert.deepEqual(await entries(emptyDest), [])
  })

  test('non-canonical PieceCID spelling routes managed get --no-decrypt and share to /public', async () => {
    const b58Piece = CID.parse(secretFile.pieceCid).toString(base58btc)
    assert.notEqual(b58Piece, secretFile.pieceCid)

    // Make /ipfs fail with 503 so only the direct /public route can succeed.
    server.use(
      http.get(
        `${SP}/ipfs/:cid`,
        () => new HttpResponse(null, { status: 503 })
      ),
      http.get(`${SP}/public/:pieceCid`, ({ params }) => {
        if (String(params.pieceCid) !== secretFile.pieceCid) {
          return new HttpResponse(null, { status: 404 })
        }
        return new HttpResponse(new Blob([secretFile.bytes as BlobPart]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      })
    )

    const out = join(cwd, 'b58-piece.car')
    const fetched = await run(
      ['get', b58Piece, '--no-decrypt', '--output', out],
      envWith(grant)
    )
    assert.ok(fetched.json.data, JSON.stringify(fetched.json))
    assert.deepEqual(new Uint8Array(await readFile(out)), secretFile.bytes)

    const shared = await run(['share', b58Piece], envWith(grant))
    const data = shared.json.data as Record<string, unknown>
    assert.ok(data, JSON.stringify(shared.json))
    assert.equal(data.ref, 'res_memo')
    assert.equal(data.rootCid, secretFile.rootCid)
  })

  test('formatDisplayPath and safeToEcho handle control, zero-width, line-separator, and bidi characters', async () => {
    const tricky = 'report\x1b[2J\x07\n\u200b\u2028\u202e\ufeff.txt'
    const formatted = formatDisplayPath(tricky)
    assert.equal(
      formatted,
      'report\\x1b[2J\\x07\\n\\u200b\\u2028\\u202e\\ufeff.txt'
    )
    assert.equal(
      formatDisplayPath('/tmp/café-日本語.txt'),
      '/tmp/café-日本語.txt'
    )
    assert.equal(safeToEcho('bafy123'), true)
    assert.equal(safeToEcho('bad\x1b[31m'), false)
    assert.equal(safeToEcho('bad\u202e'), false)
    assert.equal(safeToEcho('bad\u200b'), false)

    if (POSIX_ONLY) {
      server.use(...provider([secretFile]))
      const shared = await run(['share', 'res_memo'], envWith(grant))
      const url = (shared.json.data as { url: string }).url
      const out = join(cwd, 'line1\nline2.txt')

      const human = await invoke(cli, ['get', url, '--output', out], {
        env: anonEnv(),
        tty: true,
      })
      assert.equal(human.exitCode, 0, human.stderr)
      assert.ok(human.stdout.includes('line1\\nline2.txt'), human.stdout)
      assert.equal(human.stdout.trim().split('\n').length, 1)

      const exists = await run(['get', url, '--output', out], anonEnv())
      const err = exists.json.error as { code: string; message: string }
      assert.equal(err.code, 'output_exists')
      assert.ok(err.message.includes('line1\\nline2.txt'), err.message)
      assert.ok(!err.message.includes('\n'))
    }
  })

  test('CIDv0 lookup propagates local-state decoding errors instead of falling back', async () => {
    const corruptDir = join(work, 'corrupt-db')
    const db = openDatabase(corruptDir)
    const block = new Uint8Array([0x0a, 0x02, 0x08, 0x01])
    const cidV0 = CID.createV0(await sha256.digest(block))
    const cidV1 = cidV0.toV1().toString()
    db.prepare(
      `INSERT INTO resources (
        ref, kind, name, encrypted, chain_id, payer, piece_cid, root_cid,
        size, copies, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'res_corrupt',
      'file',
      'encrypted.fee',
      1,
      String(CALIBRATION),
      OWNER,
      secretFile.pieceCid,
      cidV1,
      10,
      '{not-valid-json',
      'active',
      '2026-12-06T00:00:00.000Z'
    )
    db.close()

    const result = await invoke(cli, ['share', cidV0.toString()], {
      env: envWith(grant, { FILECOIN_CONFIG_DIR: corruptDir }),
    })
    const json = assertContract(result)
    assert.equal(
      (json.error as { code: string }).code,
      'internal_error',
      JSON.stringify(json)
    )
  })

  test('plain PieceCID download keeps default parent directory permissions', async () => {
    server.use(...provider([plainFile]))
    const sibling = join(cwd, 'default-dir')
    await mkdir(sibling, { recursive: true })
    const expectedMode = (await stat(sibling)).mode & 0o777

    const out = join(cwd, 'new-parent', 'plain.car')
    const fetched = await run(
      ['get', plainFile.pieceCid, '--no-decrypt', '--output', out],
      anonEnv()
    )
    assert.ok(fetched.json.data, JSON.stringify(fetched.json))
    if (POSIX_ONLY) {
      const actualMode = (await stat(join(cwd, 'new-parent'))).mode & 0o777
      assert.equal(actualMode, expectedMode)
    }
  })
})
