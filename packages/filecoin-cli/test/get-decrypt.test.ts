/**
 * Runs `filecoin get` in process on encrypted uploads, against a provider
 * mocked with msw: the outer DAG streams from `/ipfs`, or the stored piece
 * comes from `/public`, and `get` decrypts it with the Grants in
 * `FILECOIN_GRANT`. The envelopes come from the CLI's own
 * encrypted put and from filecoin-pin's golden fixtures.
 *
 * @see ../../../docs/filecoin/encryption.md#how-get-decrypts
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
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
import {
  ENVELOPE_PROBE_BYTES,
  isEnvelope,
} from '@filecoin-project/encryption/envelope'
import { decodeDagPb, importBytes } from '@filecoin-project/unixfs'
import { CarWriter } from '@ipld/car'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { CID } from 'multiformats/cid'
import * as Raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { openDatabase } from '../src/state/db.ts'
import { saveResource } from '../src/state/resources.ts'
import { DFS_CAR_ACCEPT, decryptPieceCar } from '../src/storage/dag.ts'
import { type Block, carStream, dfsBlocks } from './dfs-car.ts'
import {
  API,
  asPiece,
  CALIBRATION,
  encryptPath as encryptPathWith,
  entries,
  envWith as envWithConfig,
  GOLDEN,
  GROUP_KEY,
  makeGrant as makeGrantFor,
  type OuterUpload as Outer,
  type PackedUpload,
  packOuter,
  providerHandlers,
  rearranged,
  runCli,
  SP,
  type StoredPiece,
  saveManaged,
  VECTOR_GROUP_KEY,
} from './fixtures.ts'
import { openConfig, POSIX_ONLY } from './helpers.ts'
import { OWNER } from './registry.ts'

const NOW = Math.floor(Date.now() / 1000)
const SESSION_KEY = generatePrivateKey()

const server = setupServer()
let work: string
let cwd: string
/** The working directory before the tests moved into `work`. */
let home: string

/** A Grant for the test session key, issued as the console issues it. */
const makeGrant = (options?: {
  groupKeyId?: Hex
  group?: string
  expires?: number
}) => makeGrantFor(SESSION_KEY, options)

/** The env of a run: the folder, the API, the session key and its Grants. */
const envWith = (grant?: string) =>
  envWithConfig(join(work, 'filecoin'), SESSION_KEY, { grant })

/** Run the CLI in process and return the contract-checked JSON result. */
const run = async (args: string[], env: Record<string, string>) =>
  (await runCli(args, env)).json

/** Pack an envelope as the outer CAR that `put` uploads. */
const outer = (envelope: Uint8Array, name: string) =>
  packOuter(work, envelope, name)

/** Encrypt `path` as `put --encrypt` does, with a Grant for GROUP_KEY. */
const encryptPath = (path: string, grant: string) =>
  encryptPathWith(work, path, SESSION_KEY, grant)

/** Save an encrypted resource for `ref` whose copy is on the mocked provider. */
const saveEncrypted = (
  ref: string,
  kind: 'file' | 'folder',
  upload: Pick<PackedUpload, 'rootCid' | 'pieceCid' | 'bytes'>
) => saveManaged(join(work, 'filecoin'), ref, kind, upload)

/**
 * Serve each upload's outer DAG at `/ipfs/{rootCid}`, and send bare CIDs from
 * filecoin-api `/get` to the provider. `seen` records each request.
 */
const provider = (uploads: Outer[], seen: string[] = []) =>
  providerHandlers(uploads, { seen })

/**
 * `bytes` as a body sent in 64 KiB chunks, as a provider streams a piece.
 * With `slow`, each chunk waits 20 ms and is counted when sent: the mocked
 * fetch reads ahead of the CLI, so only time bounds what it reads.
 */
function chunked(
  bytes: Uint8Array,
  slow?: { sent: number }
): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (slow) await new Promise((done) => setTimeout(done, 20))
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      if (slow) slow.sent++
      controller.enqueue(bytes.slice(offset, offset + 65_536))
      offset += 65_536
    },
  })
}

/**
 * Serve each piece at `/public/{pieceCid}` in 64 KiB chunks, and send bare
 * PieceCIDs from filecoin-api `/get` to the provider. `seen` records each
 * request.
 */
function pieces(stored: StoredPiece[], seen: string[] = []) {
  return [
    http.get(`${SP}/public/:cid`, ({ params }) => {
      seen.push(`public ${params.cid}`)
      const piece = stored.find((p) => p.pieceCid === params.cid)
      if (!piece) return new HttpResponse(null, { status: 404 })
      return new HttpResponse(chunked(piece.bytes))
    }),
    http.get(`${API}/get/:cid`, ({ params }) => {
      seen.push(`api ${params.cid}`)
      return HttpResponse.redirect(`${SP}/public/${params.cid}`, 302)
    }),
  ]
}

let grant: string
/** A folder, encrypted, packed, and saved as `res_plans`. */
let plans: Outer
/** A file, encrypted and packed, outside local state. */
let memo: Outer
let plansDir: string

before(async () => {
  work = await mkdtemp(join(tmpdir(), 'filecoin-get-decrypt-'))
  home = process.cwd()
  // get writes `./<original name>` when --output is left out.
  cwd = join(work, 'cwd')
  await mkdir(cwd)
  // As process.cwd() reports it: on macOS, /var is /private/var.
  cwd = await realpath(cwd)
  process.chdir(cwd)
  grant = await makeGrant()
  plansDir = join(work, 'src', 'secret-plans')
  await mkdir(join(plansDir, 'nested'), { recursive: true })
  await writeFile(join(plansDir, 'alpha.txt'), 'alpha '.repeat(1000))
  await writeFile(join(plansDir, 'nested', 'beta.bin'), randomBytes(1_300_000))
  await writeFile(join(plansDir, 'nested', 'empty'), '')
  plans = await outer(await encryptPath(plansDir, grant), 'plans')
  saveEncrypted('res_plans', 'folder', plans)
  const memoFile = join(work, 'src', 'memo.txt')
  await writeFile(memoFile, 'a private memo\n')
  memo = await outer(await encryptPath(memoFile, grant), 'memo')
  server.listen({ onUnhandledFrame: 'error' })
})
afterEach(async () => {
  server.resetHandlers()
  // Empty, not removed: it is the process's working directory.
  for (const name of await readdir(cwd)) {
    await rm(join(cwd, name), { recursive: true, force: true })
  }
})
after(async () => {
  server.close()
  process.chdir(home)
  await rm(work, { recursive: true, force: true })
})

describe('get decrypts', () => {
  test('an encrypted ref into ./<original name>, with every file', async () => {
    const seen: string[] = []
    server.use(...provider([plans], seen))
    const result = await run(['get', 'res_plans'], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    const data = result.data as Record<string, unknown>
    assert.equal(data.kind, 'folder')
    assert.equal(data.encrypted, true)
    assert.equal(data.rootCid, plans.rootCid)
    assert.equal(data.output, join(cwd, 'secret-plans'))
    assert.equal(data.files, 3)
    assert.equal(data.size, 6000 + 1_300_000)
    assert.deepEqual(seen, [`ipfs ${plans.rootCid}`])
    for (const path of ['alpha.txt', 'nested/beta.bin', 'nested/empty']) {
      assert.deepEqual(
        await readFile(join(cwd, 'secret-plans', path)),
        await readFile(join(plansDir, path)),
        path
      )
    }
    assert.deepEqual(await entries(cwd), ['secret-plans'])
  })

  test('into --output, which keeps the original name out of the result', async () => {
    server.use(...provider([plans]))
    const output = join(cwd, 'copy')
    const result = await run(
      ['get', 'res_plans', '--output', output],
      envWith(grant)
    )
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { output: string }).output, output)
    assert.ok(!JSON.stringify(result).includes('secret-plans'))
    assert.deepEqual(
      await readFile(join(output, 'alpha.txt')),
      await readFile(join(plansDir, 'alpha.txt'))
    )
  })

  test('a bare root CID whose file is an envelope, through filecoin-api', async () => {
    const seen: string[] = []
    server.use(...provider([memo], seen))
    const result = await run(['get', memo.rootCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    const data = result.data as Record<string, unknown>
    assert.equal(data.kind, 'file')
    assert.equal(data.encrypted, true)
    assert.equal(data.files, undefined)
    assert.equal(data.output, join(cwd, 'memo.txt'))
    assert.equal(data.url, `${SP}/ipfs/${memo.rootCid}`)
    assert.deepEqual(seen, [`api ${memo.rootCid}`, `ipfs ${memo.rootCid}`])
    assert.equal(
      await readFile(join(cwd, 'memo.txt'), 'utf8'),
      'a private memo\n'
    )
  })

  test("filecoin-pin's golden report.fee and big.fee", async () => {
    const vector = await makeGrant({ groupKeyId: VECTOR_GROUP_KEY })
    const report = await outer(
      new Uint8Array(await readFile(new URL('report.fee', GOLDEN))),
      'report'
    )
    const big = await outer(
      new Uint8Array(await readFile(new URL('big.fee', GOLDEN))),
      'big'
    )
    server.use(...provider([report, big]))
    const folder = await run(['get', report.rootCid], envWith(vector))
    assert.ok(folder.data, JSON.stringify(folder))
    assert.equal((folder.data as { files: number }).files, 3)
    assert.equal(
      await readFile(join(cwd, 'report', 'hello.txt'), 'utf8'),
      'hello, filecoin\n'
    )
    assert.equal(
      await readFile(join(cwd, 'report', 'notes', 'a.md'), 'utf8'),
      '# a\n'
    )
    assert.equal((await readFile(join(cwd, 'report', 'empty.bin'))).length, 0)
    const file = await run(['get', big.rootCid], envWith(vector))
    assert.ok(file.data, JSON.stringify(file))
    assert.equal((file.data as { size: number }).size, 1_100_000)
    assert.equal((await readFile(join(cwd, 'big.bin'))).length, 1_100_000)
  })

  test('refuses an existing default output and fails fast when --output exists', async () => {
    const seen: string[] = []
    server.use(...provider([memo, plans], seen))
    await writeFile(join(cwd, 'memo.txt'), 'old')
    const refused = await run(['get', memo.rootCid], envWith(grant))
    assert.equal((refused.error as { code: string }).code, 'output_exists')
    assert.equal(await readFile(join(cwd, 'memo.txt'), 'utf8'), 'old')

    seen.length = 0
    const taken = await run(
      ['get', 'res_plans', '--output', join(cwd, 'memo.txt')],
      envWith(grant)
    )
    assert.equal((taken.error as { code: string }).code, 'output_exists')
    assert.deepEqual(seen, [])
    assert.deepEqual(await entries(cwd), ['memo.txt'])
  })
})

describe('get leaves nothing behind', () => {
  test('for a PieceCID no provider has, not even a parent folder', async () => {
    server.use(...pieces([]))
    const missing = asPiece(new Uint8Array(randomBytes(3000))).pieceCid
    for (const flags of [[], ['--no-decrypt']]) {
      const result = await run(
        ['get', missing, '--output', join(cwd, 'new-parent', 'out'), ...flags],
        envWith()
      )
      assert.equal((result.error as { code: string }).code, 'not_found')
    }
    assert.deepEqual(await entries(cwd), [])
  })

  test("but the decrypted output, for an encrypted ref's PieceCID named with a slash", async () => {
    const upload = await outer(
      await encryptPath(join(work, 'src', 'memo.txt'), grant),
      'slash'
    )
    const db = openDatabase(join(work, 'filecoin'))
    saveResource(db, {
      ref: 'res_slash',
      kind: 'file',
      name: 'team/fwd',
      encrypted: true,
      chainId: String(CALIBRATION),
      payer: OWNER,
      pieceCid: upload.pieceCid,
      rootCid: upload.rootCid,
      size: upload.bytes.length,
      copies: [
        { providerId: '9', dataSetId: '2', pieceId: '0', serviceURL: SP },
      ],
      status: 'active',
      createdAt: '2026-12-05T00:00:00.000Z',
    })
    db.close()
    server.use(...pieces([upload]))
    const result = await run(['get', upload.pieceCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { ref?: string }).ref, 'res_slash')
    assert.deepEqual(await entries(cwd), ['memo.txt'])
  })

  test('for a stored piece with --no-decrypt, staged away from a sibling .filecoin-partial', async () => {
    server.use(...pieces([plans]))
    const output = join(cwd, 'plans.car')
    const sibling = `${output}.filecoin-partial`
    await writeFile(sibling, 'not ours')
    const result = await run(
      ['get', plans.pieceCid, '--no-decrypt', '--output', output],
      envWith()
    )
    assert.ok(result.data, JSON.stringify(result))
    assert.deepEqual(new Uint8Array(await readFile(output)), plans.bytes)
    assert.equal(await readFile(sibling, 'utf8'), 'not ours')
    assert.deepEqual(await entries(cwd), [
      'plans.car',
      'plans.car.filecoin-partial',
    ])
  })
})

describe('get stages decrypted output', () => {
  test('beside the output, and leaves a sibling .filecoin-partial alone', async () => {
    server.use(...provider([memo]))
    const sibling = join(cwd, 'memo.txt.filecoin-partial')
    await writeFile(sibling, 'not ours')
    const result = await run(['get', memo.rootCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.equal(await readFile(sibling, 'utf8'), 'not ours')
    assert.deepEqual(await entries(cwd), [
      'memo.txt',
      'memo.txt.filecoin-partial',
    ])
  })

  test('owner-only: files 0600 and folders 0700', POSIX_ONLY, async () => {
    server.use(...provider([plans]))
    const result = await run(['get', 'res_plans'], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    const mode = async (path: string) =>
      (await stat(join(cwd, 'secret-plans', path))).mode & 0o777
    assert.equal(await mode(''), 0o700)
    assert.equal(await mode('nested'), 0o700)
    assert.equal(await mode('alpha.txt'), 0o600)
    assert.equal(await mode('nested/beta.bin'), 0o600)
  })

  test('until the download ends cleanly: a failure after the envelope publishes nothing', async () => {
    const bytes = randomBytes(64)
    const extra: Block = {
      cid: CID.create(1, Raw.code, await sha256.digest(bytes)),
      bytes,
    }
    // The whole envelope, then a block the DAG doesn't have.
    async function* blocks() {
      yield* dfsBlocks(memo.car)
      yield extra
    }
    server.use(
      http.get(`${SP}/ipfs/:cid`, async () => {
        const chunks: Uint8Array[] = []
        for await (const chunk of carStream(
          CID.parse(memo.rootCid),
          blocks()
        )) {
          chunks.push(chunk)
        }
        return new HttpResponse(new Blob(chunks as BlobPart[]), {
          headers: { 'content-type': DFS_CAR_ACCEPT },
        })
      }),
      ...provider([memo])
    )
    const result = await run(['get', memo.rootCid], envWith(grant))
    const error = result.error as { code: string }
    assert.equal(error.code, 'verification_failed', JSON.stringify(result))
    assert.deepEqual(await entries(cwd), [])
  })

  test('a failed decryption leaves a sibling .filecoin-partial alone', async () => {
    const fake = await outer(randomBytes(1000), 'fake-sibling')
    saveEncrypted('res_fake_sibling', 'file', fake)
    server.use(...provider([fake]))
    await writeFile(join(cwd, 'x.filecoin-partial'), 'not ours')
    const result = await run(
      ['get', 'res_fake_sibling', '--output', join(cwd, 'x')],
      envWith(grant)
    )
    assert.equal((result.error as { code: string }).code, 'decrypt_failed')
    assert.deepEqual(await entries(cwd), ['x.filecoin-partial'])
  })
})

describe('get refuses to decrypt', () => {
  test('a modified envelope, early or late, and leaves nothing behind', async () => {
    const stored = await readFile(join(work, 'outer', 'plans', 'encrypted.fee'))
    // A byte of ciphertext in the first chunk, which fails while the rest
    // downloads, and one in the last: the outer DAG is valid, a tag is not.
    for (const at of [1000, stored.length - 100]) {
      const envelope = new Uint8Array(stored)
      envelope[at] = (envelope[at] as number) ^ 1
      const tampered = await outer(envelope, `tampered-${at}`)
      server.use(...provider([tampered]))
      const result = await run(['get', tampered.rootCid], envWith(grant))
      const error = result.error as {
        code: string
        details: { reason: string }
      }
      assert.equal(error.code, 'decrypt_failed', JSON.stringify(result))
      assert.equal(error.details.reason, 'wrong-key-or-modified')
      assert.deepEqual(await entries(cwd), [])
    }
  })

  test('a download cut short, as verification_failed, and leaves nothing behind', async () => {
    server.use(
      http.get(`${SP}/ipfs/:cid`, async () => {
        const chunks: Uint8Array[] = []
        for await (const chunk of carStream(
          CID.parse(plans.rootCid),
          dfsBlocks(plans.car)
        )) {
          chunks.push(chunk)
        }
        // Drop the last block: the walk ends before the DAG does.
        return new HttpResponse(new Blob(chunks.slice(0, -1) as BlobPart[]), {
          headers: { 'content-type': DFS_CAR_ACCEPT },
        })
      })
    )
    const result = await run(['get', 'res_plans'], envWith(grant))
    const error = result.error as { code: string }
    assert.equal(error.code, 'verification_failed', JSON.stringify(result))
    assert.deepEqual(await entries(cwd), [])
  })

  test('an encrypted ref without a Grant, before downloading', async () => {
    const seen: string[] = []
    server.use(...provider([plans], seen))
    const result = await run(['get', 'res_plans'], envWith())
    const error = result.error as { code: string; details: { reason: string } }
    assert.equal(error.code, 'grant_required', JSON.stringify(result))
    assert.equal(error.details.reason, 'no-grant')
    assert.deepEqual(seen, [])
    const next = result.next as { by: string; description: string }[]
    assert.equal(next[0]?.by, 'user')
    assert.match(next[0]?.description ?? '', /FILECOIN_GRANT/)
  })

  test('with only expired saved Grants, before downloading', async () => {
    const seen: string[] = []
    server.use(...provider([plans], seen))
    const expired = await makeGrant({ expires: NOW - 60 })
    const config = openConfig(join(work, 'filecoin'))
    config.set('sessions.calibration', {
      privateKey: SESSION_KEY,
      address: privateKeyToAccount(SESSION_KEY).address,
      rootAddress: OWNER,
      scopes: [],
      fromBlock: '0',
      groupKeyId: GROUP_KEY,
      grants: [
        {
          text: expired,
          node: 'groupKey',
          expiresAt: new Date((NOW - 60) * 1000).toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
    })
    try {
      const { FILECOIN_SESSION_KEY, FILECOIN_ROOT_ADDRESS, ...env } = envWith()
      const result = await run(['get', 'res_plans'], env)
      const error = result.error as {
        code: string
        details: { reason: string }
      }
      assert.equal(error.code, 'grant_required', JSON.stringify(result))
      assert.equal(error.details.reason, 'expired')
      assert.deepEqual(seen, [])
      const next = result.next as { command?: string }[]
      assert.equal(
        next[0]?.command,
        'filecoin grants request --network calibration'
      )
    } finally {
      config.delete('sessions.calibration')
    }
  })

  test('with only an expired Grant', async () => {
    server.use(...provider([plans]))
    const expired = await makeGrant({ expires: NOW - 60 })
    const result = await run(['get', 'res_plans'], envWith(expired))
    const error = result.error as { code: string; details: { reason: string } }
    assert.equal(error.code, 'grant_required', JSON.stringify(result))
    assert.equal(error.details.reason, 'expired')
  })

  test('an envelope of another group key, as not-owner', async () => {
    server.use(...provider([memo]))
    const other = await makeGrant({ groupKeyId: VECTOR_GROUP_KEY })
    const result = await run(['get', memo.rootCid], envWith(other))
    const error = result.error as { code: string; details: { reason: string } }
    assert.equal(error.code, 'decrypt_failed', JSON.stringify(result))
    assert.equal(error.details.reason, 'not-owner')
    assert.deepEqual(await entries(cwd), [])
  })

  test('a bare CID without a session key, with a login that asks for a Grant', async () => {
    server.use(...provider([memo]))
    const { FILECOIN_SESSION_KEY, FILECOIN_ROOT_ADDRESS, ...env } = envWith()
    const result = await run(['get', memo.rootCid], env)
    const error = result.error as { code: string }
    assert.equal(error.code, 'auth_required', JSON.stringify(result))
    const next = result.next as { command?: string }[]
    assert.equal(
      next[0]?.command,
      'filecoin login --network calibration --encrypt'
    )
    assert.deepEqual(await entries(cwd), [])
  })

  test('an encrypted ref whose file is not an envelope', async () => {
    const fake = await outer(randomBytes(300_000), 'fake')
    saveEncrypted('res_fake', 'file', fake)
    server.use(...provider([fake]))
    const result = await run(['get', 'res_fake'], envWith(grant))
    const error = result.error as { code: string }
    assert.equal(error.code, 'decrypt_failed', JSON.stringify(result))
    assert.deepEqual(await entries(cwd), [])
  })
})

describe('get without decrypting', () => {
  test('writes a plain root file as it is, small or past the probe', async () => {
    for (const size of [10, 1_500_000]) {
      const bytes = randomBytes(size)
      const plain = await outer(bytes, `plain-${size}`)
      server.use(...provider([plain]))
      const output = join(cwd, `plain-${size}`)
      const result = await run(
        ['get', plain.rootCid, '--output', output],
        envWith()
      )
      assert.ok(result.data, JSON.stringify(result))
      assert.equal((result.data as { encrypted?: true }).encrypted, undefined)
      assert.deepEqual(await readFile(output), bytes)
    }
  })

  test('--no-decrypt keeps the ciphertext of a ref, a root CID, or a PieceCID, with no Grant', async () => {
    const seen: string[] = []
    server.use(...provider([plans, memo], seen), ...pieces([plans]))
    const envelope = join(cwd, 'plans.fee')
    const ref = await run(
      ['get', 'res_plans', '--no-decrypt', '--output', envelope],
      envWith()
    )
    assert.ok(ref.data, JSON.stringify(ref))
    assert.equal((ref.data as { encrypted?: true }).encrypted, undefined)
    const head = (await readFile(envelope)).subarray(0, ENVELOPE_PROBE_BYTES)
    assert.equal(await isEnvelope(head), true)

    const taken = await run(
      ['get', 'res_plans', '--no-decrypt', '--output', envelope],
      envWith()
    )
    assert.equal((taken.error as { code: string }).code, 'output_exists')

    const bare = await run(['get', memo.rootCid, '--no-decrypt'], envWith())
    assert.ok(bare.data, JSON.stringify(bare))
    assert.equal(
      await isEnvelope(await readFile(join(cwd, memo.rootCid))),
      true
    )

    const stored = join(cwd, 'stored.car')
    const piece = await run(
      ['get', plans.pieceCid, '--no-decrypt', '--output', stored],
      envWith()
    )
    assert.ok(piece.data, JSON.stringify(piece))
    assert.deepEqual(new Uint8Array(await readFile(stored)), plans.bytes)
  })
})

describe('get decrypts a PieceCID', () => {
  test('of an encrypted ref, from the stored piece', async () => {
    const seen: string[] = []
    server.use(...pieces([plans], seen))
    const result = await run(['get', plans.pieceCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.deepEqual(result.data, {
      kind: 'folder',
      ref: 'res_plans',
      pieceCid: plans.pieceCid,
      rootCid: plans.rootCid,
      output: join(cwd, 'secret-plans'),
      size: 6000 + 1_300_000,
      files: 3,
      encrypted: true,
      url: `${SP}/public/${plans.pieceCid}`,
    })
    assert.deepEqual(seen, [`public ${plans.pieceCid}`])
    assert.deepEqual(
      await readFile(join(cwd, 'secret-plans', 'nested', 'beta.bin')),
      await readFile(join(plansDir, 'nested', 'beta.bin'))
    )
    assert.deepEqual(await entries(cwd), ['secret-plans'])
  })

  test('streams a depth-first piece into the decryption, with no copy on disk', async () => {
    const copies: string[][] = []
    const half = Math.floor(plans.bytes.length / 2)
    server.use(
      http.get(`${SP}/public/:cid`, () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(plans.bytes.slice(0, half))
            // Halfway, while the decryption runs: any copy of the piece?
            await new Promise((done) => setTimeout(done, 50))
            const names = await readdir(cwd, { recursive: true })
            copies.push(names.filter((name) => name.endsWith('piece')))
            controller.enqueue(plans.bytes.slice(half))
            controller.close()
          },
        })
        return new HttpResponse(body)
      })
    )
    const result = await run(['get', plans.pieceCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { encrypted?: true }).encrypted, true)
    assert.deepEqual(copies, [[]])
  })

  test("downloads a ref's piece again to disk when its CAR is in another order", async () => {
    // Root last, leaves in order: an order no other test stores.
    const piece = await rearranged(plans, (blocks) => [
      ...blocks.slice(1),
      blocks[0] as Block,
    ])
    saveEncrypted('res_reversed', 'folder', piece)
    const seen: string[] = []
    server.use(...pieces([piece], seen))
    const output = join(cwd, 'reversed')
    const result = await run(
      ['get', piece.pieceCid, '--output', output],
      envWith(grant)
    )
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { ref?: string }).ref, 'res_reversed')
    assert.deepEqual(
      await readFile(join(output, 'alpha.txt')),
      await readFile(join(plansDir, 'alpha.txt'))
    )
    // The stream stops at the first block out of order; the copy reads all.
    assert.deepEqual(seen, [
      `public ${piece.pieceCid}`,
      `public ${piece.pieceCid}`,
    ])
  })

  test('of an encrypted ref without a Grant, before downloading', async () => {
    const seen: string[] = []
    server.use(...pieces([plans], seen))
    const result = await run(['get', plans.pieceCid], envWith())
    assert.equal((result.error as { code: string }).code, 'grant_required')
    assert.deepEqual(seen, [])
  })

  test('outside local state, whatever order the CAR lists its blocks in', async () => {
    const orders: Record<string, (blocks: Block[]) => Block[]> = {
      'root last': (blocks) => blocks.toReversed(),
      shuffled: (blocks) => [
        ...blocks.slice(1).toReversed(),
        blocks[0] as Block,
      ],
    }
    for (const [name, order] of Object.entries(orders)) {
      const piece = await rearranged(plans, order)
      const seen: string[] = []
      server.use(...pieces([piece], seen))
      const output = join(cwd, name)
      const result = await run(
        ['get', piece.pieceCid, '--output', output],
        envWith(grant)
      )
      assert.ok(result.data, `${name}: ${JSON.stringify(result)}`)
      assert.equal((result.data as { encrypted?: true }).encrypted, true)
      assert.equal(
        (result.data as { pieceCid?: string }).pieceCid,
        piece.pieceCid
      )
      assert.equal((result.data as { rootCid?: string }).rootCid, plans.rootCid)
      assert.deepEqual(
        await readFile(join(output, 'alpha.txt')),
        await readFile(join(plansDir, 'alpha.txt')),
        name
      )
      assert.deepEqual(seen, [
        `api ${piece.pieceCid}`,
        `public ${piece.pieceCid}`,
      ])
    }
  })

  test('keeps a piece that holds no encrypted upload as stored', async () => {
    const plain = await outer(randomBytes(5000), 'plain-piece')
    const raw = asPiece(new Uint8Array(randomBytes(3000)))
    const car = asPiece(plain.bytes)
    // A CAR whose root is DAG-CBOR, which the UnixFS walk can't read.
    const node = new TextEncoder().encode('not UnixFS')
    const cborRoot = CID.create(1, 0x71, await sha256.digest(node))
    const chunks: Uint8Array[] = []
    for await (const chunk of carStream(cborRoot, [
      { cid: cborRoot, bytes: node },
    ])) {
      chunks.push(chunk)
    }
    const cbor = asPiece(new Uint8Array(Buffer.concat(chunks)))
    server.use(...pieces([car, raw, cbor]))
    for (const piece of [car, raw, cbor]) {
      const result = await run(['get', piece.pieceCid], envWith())
      assert.ok(result.data, JSON.stringify(result))
      assert.equal((result.data as { encrypted?: true }).encrypted, undefined)
      assert.deepEqual(
        new Uint8Array(await readFile(join(cwd, piece.pieceCid))),
        piece.bytes
      )
    }
    assert.deepEqual(
      await entries(cwd),
      [car.pieceCid, raw.pieceCid, cbor.pieceCid].sort()
    )
  })

  test('keeps a plain piece past the probe that arrives in chunks, with one download', {
    timeout: 20_000,
  }, async () => {
    const plain = asPiece(
      (await outer(randomBytes(3 * 1024 * 1024), 'big-plain')).bytes
    )
    const seen: string[] = []
    server.use(...pieces([plain], seen))
    const result = await run(['get', plain.pieceCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { encrypted?: true }).encrypted, undefined)
    assert.deepEqual(
      new Uint8Array(await readFile(join(cwd, plain.pieceCid))),
      plain.bytes
    )
    assert.deepEqual(seen, [
      `api ${plain.pieceCid}`,
      `public ${plain.pieceCid}`,
    ])
    assert.deepEqual(await entries(cwd), [plain.pieceCid])
  })

  test('keeps a CAR with more than one root as stored, even if the first is an envelope', async () => {
    const blocks: Block[] = []
    for await (const block of dfsBlocks(memo.car)) blocks.push(block)
    const other = new TextEncoder().encode('another root')
    const otherCid = CID.create(1, Raw.code, await sha256.digest(other))
    const writer = CarWriter.create([CID.parse(memo.rootCid), otherCid])
    const chunks: Uint8Array[] = []
    const reading = (async () => {
      for await (const chunk of writer.out) chunks.push(chunk)
    })()
    for (const block of [...blocks, { cid: otherCid, bytes: other }]) {
      await writer.writer.put(block)
    }
    await writer.writer.close()
    await reading
    const piece = asPiece(new Uint8Array(Buffer.concat(chunks)))
    const seen: string[] = []
    server.use(...pieces([piece], seen))
    const result = await run(['get', piece.pieceCid], envWith(grant))
    assert.ok(result.data, JSON.stringify(result))
    assert.equal((result.data as { encrypted?: true }).encrypted, undefined)
    assert.deepEqual(
      new Uint8Array(await readFile(join(cwd, piece.pieceCid))),
      piece.bytes
    )
    // Decided from the header: no decryption, and one download.
    assert.deepEqual(seen, [
      `api ${piece.pieceCid}`,
      `public ${piece.pieceCid}`,
    ])
  })

  test('refuses a plain CAR served for another PieceCID', async () => {
    const plain = asPiece((await outer(randomBytes(4000), 'wrong-piece')).bytes)
    const asked = asPiece(new Uint8Array(randomBytes(3000))).pieceCid
    server.use(
      // Any PieceCID: the provider answers with the plain CAR.
      ...pieces([]).slice(1),
      http.get(`${SP}/public/:cid`, () => new HttpResponse(plain.bytes))
    )
    for (const flags of [[], ['--no-decrypt']]) {
      const result = await run(['get', asked, ...flags], envWith())
      assert.equal(
        (result.error as { code: string }).code,
        'verification_failed',
        JSON.stringify(result)
      )
    }
    assert.deepEqual(await entries(cwd), [])
  })

  test('refuses a piece that misses a block, with one download, and leaves nothing behind', async () => {
    const piece = await rearranged(plans, (blocks) => blocks.slice(0, -1))
    const seen: string[] = []
    server.use(...pieces([piece], seen))
    const result = await run(['get', piece.pieceCid], envWith(grant))
    assert.equal(
      (result.error as { code: string }).code,
      'verification_failed',
      JSON.stringify(result)
    )
    // Only a block out of order downloads the piece again.
    assert.deepEqual(seen, [
      `api ${piece.pieceCid}`,
      `public ${piece.pieceCid}`,
    ])
    assert.deepEqual(await entries(cwd), [])
  })

  test('refuses an encrypted CAR that ends inside its last section, with one download', async () => {
    const piece = asPiece(plans.bytes.slice(0, -100))
    const seen: string[] = []
    server.use(...pieces([piece], seen))
    const result = await run(['get', piece.pieceCid], envWith(grant))
    assert.equal(
      (result.error as { code: string }).code,
      'verification_failed',
      JSON.stringify(result)
    )
    assert.deepEqual(seen, [
      `api ${piece.pieceCid}`,
      `public ${piece.pieceCid}`,
    ])
    assert.deepEqual(await entries(cwd), [])
  })

  test('checks every section of a CID on the disk route, as the stream does', async () => {
    const order = (last: Block) => (blocks: Block[]) => [
      ...blocks.toReversed(),
      last,
    ]
    const blocks: Block[] = []
    for await (const block of dfsBlocks(plans.car, { dups: false })) {
      blocks.push(block)
    }
    const repeated = blocks.at(-1) as Block
    const corrupt = new Uint8Array(repeated.bytes)
    corrupt[0] ^= 1
    const cases: [string, StoredPiece, string | undefined][] = [
      [
        'a repeat that matches its CID',
        await rearranged(plans, order(repeated)),
        undefined,
      ],
      [
        'a later section that does not',
        await rearranged(plans, order({ cid: repeated.cid, bytes: corrupt })),
        'verification_failed',
      ],
      [
        'an earlier section that does not',
        await rearranged(plans, (blocks) => [
          { cid: repeated.cid, bytes: corrupt },
          ...blocks.toReversed(),
        ]),
        'verification_failed',
      ],
    ]
    for (const [name, stored, code] of cases) {
      const seen: string[] = []
      server.use(...pieces([stored], seen))
      const output = join(cwd, 'repeat')
      const result = await run(
        ['get', stored.pieceCid, '--output', output],
        envWith(grant)
      )
      if (code) {
        assert.equal((result.error as { code: string }).code, code, name)
        assert.deepEqual(await entries(cwd), [], name)
      } else {
        assert.ok(result.data, `${name}: ${JSON.stringify(result)}`)
        assert.equal((result.data as { encrypted?: true }).encrypted, true)
        await rm(output, { recursive: true })
      }
      assert.deepEqual(
        seen,
        [`api ${stored.pieceCid}`, `public ${stored.pieceCid}`],
        name
      )
    }
  })

  test('refuses an encrypted CAR with a block outside the DAG or a cut section, in order or not', async () => {
    const bytes = new TextEncoder().encode('outside the DAG')
    const extra: Block = {
      cid: CID.create(1, Raw.code, await sha256.digest(bytes)),
      bytes,
    }
    const cases: Record<string, StoredPiece> = {
      'in order, a block after the DAG': await rearranged(plans, (blocks) => [
        ...blocks,
        extra,
      ]),
      'root last, a block outside the DAG': await rearranged(
        plans,
        (blocks) => [...blocks.toReversed(), extra]
      ),
    }
    const cut = cases['root last, a block outside the DAG'] as StoredPiece
    cases['root last, cut inside a section after the DAG'] = asPiece(
      cut.bytes.slice(0, -5)
    )
    for (const [name, piece] of Object.entries(cases)) {
      const seen: string[] = []
      server.use(...pieces([piece], seen))
      const result = await run(['get', piece.pieceCid], envWith(grant))
      assert.equal(
        (result.error as { code: string }).code,
        'verification_failed',
        `${name}: ${JSON.stringify(result)}`
      )
      // With no ref, the copy made while streaming is the one decrypted.
      assert.deepEqual(
        seen,
        [`api ${piece.pieceCid}`, `public ${piece.pieceCid}`],
        name
      )
      assert.deepEqual(await entries(cwd), [], name)
    }
  })

  test('refuses a piece that misses or breaks a block while the probe holds the envelope', async () => {
    // 64 KiB leaves: the first one holds the whole header, well under the
    // 1 MiB probe, and the second is left out of the CAR or changed.
    const envelope = await encryptPath(plansDir, grant)
    const blocks: Block[] = []
    const { cid } = await importBytes(
      envelope,
      {
        put: (cid, bytes) =>
          blocks.push({
            cid: CID.decode(cid.bytes),
            bytes: new Uint8Array(bytes),
          }),
      },
      { chunkSize: 65_536 }
    )
    const root = CID.decode(cid.bytes)
    const byCid = new Map(blocks.map((b) => [b.cid.toString(), b]))
    const rootBlock = byCid.get(root.toString()) as Block
    // In file order, from the root's links: the importer writes leaves
    // concurrently.
    const leaves = decodeDagPb(rootBlock.bytes).links.map(
      (link) => byCid.get(CID.decode(link.hash.bytes).toString()) as Block
    )
    assert.ok(leaves.length > 2)
    const second = leaves[1] as Block
    const broken = new Uint8Array(second.bytes)
    broken[0] ^= 1
    const cases: [string, Block[], boolean][] = [
      // A missing block is one out of order to the stream, so the copy runs
      // to the end and the disk route reports it.
      ['missing', [rootBlock, leaves[0] as Block, ...leaves.slice(2)], false],
      [
        'broken',
        [
          rootBlock,
          leaves[0] as Block,
          { cid: second.cid, bytes: broken },
          ...leaves.slice(2),
        ],
        true,
      ],
    ]
    for (const [name, order, stops] of cases) {
      const chunks: Uint8Array[] = []
      for await (const chunk of carStream(root, order)) chunks.push(chunk)
      const piece = asPiece(new Uint8Array(Buffer.concat(chunks)))
      const slow = { sent: 0 }
      server.use(
        ...pieces([]).slice(1),
        http.get(
          `${SP}/public/:cid`,
          () => new HttpResponse(chunked(piece.bytes, slow))
        )
      )
      const result = await run(['get', piece.pieceCid], envWith(grant))
      assert.equal(
        (result.error as { code: string }).code,
        'verification_failed',
        `${name}: ${JSON.stringify(result)}`
      )
      if (stops) {
        // The error stops the download: the rest of the piece isn't copied.
        const total = Math.ceil(piece.bytes.length / 65_536)
        assert.ok(slow.sent < total / 2, `${slow.sent} of ${total} chunks`)
      }
      assert.deepEqual(await entries(cwd), [], name)
    }
  })

  test('refuses bytes that do not match the PieceCID, and leaves nothing behind', async () => {
    server.use(
      http.get(`${SP}/public/:cid`, () => {
        const bytes = new Uint8Array(plans.bytes)
        bytes[bytes.length - 10] ^= 1
        return new HttpResponse(bytes)
      })
    )
    const result = await run(['get', plans.pieceCid], envWith(grant))
    assert.equal((result.error as { code: string }).code, 'verification_failed')
    assert.deepEqual(await entries(cwd), [])
  })
})

describe('decryptPieceCar', () => {
  test('reports an interrupt as it is, not as a plain root', async () => {
    const stop = new AbortController()
    stop.abort()
    await assert.rejects(
      decryptPieceCar({
        car: plans.car,
        blocks: new Map(),
        complete: true,
        root: CID.parse(plans.rootCid),
        decrypt: {
          mode: 'detect',
          open: () => Promise.reject(new Error('Not reached.')),
        },
        url: SP,
        signal: stop.signal,
      }),
      { name: 'AbortError' }
    )
  })
})
