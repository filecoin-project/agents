/**
 * Runs `filecoin get` in process on encrypted uploads, against a provider
 * mocked with msw: the outer DAG streams from `/ipfs`, and `get` decrypts it
 * with the Grants in `FILECOIN_GRANT`. The envelopes come from the CLI's own
 * encrypted put and from filecoin-pin's golden fixtures.
 *
 * @see ../../../docs/filecoin/encryption.md#how-get-decrypts
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, test } from 'node:test'
import {
  issueGrant,
  keyAgreementParams,
} from '@filecoin-project/encryption/grant'
import * as Piece from '@filoz/synapse-core/piece'
import { assertContract, invoke } from 'clipact/testing'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { CID } from 'multiformats/cid'
import * as Raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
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
import { openConfig, POSIX_ONLY, packFile } from './helpers.ts'
import { OWNER, OWNER_KEY } from './registry.ts'

const API = 'http://api.test'
const SP = 'http://sp.test/base'
const CALIBRATION = 314159
const NOW = Math.floor(Date.now() / 1000)
/** The group key a Grant from the console names by default. */
const GROUP_KEY: Hex = '0x02ca08cf7e0222c8432adc159232b7eb'
/** The group key of filecoin-pin's golden envelopes. */
const VECTOR_GROUP_KEY: Hex = '0x00112233445566778899aabbccddeeff'
/** filecoin-pin's golden envelopes, kept by the encryption package. */
const GOLDEN = new URL(
  '../../encryption/test/fixtures/filecoin-pin/',
  import.meta.url
)
const SESSION_KEY = generatePrivateKey()

const server = setupServer()
let work: string
let cwd: string
/** The working directory before the tests moved into `work`. */
let home: string

/** A Grant for the test session key, issued as the console issues it. */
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

/** The env of a run: the folder, the API, the session key and its Grants. */
function envWith(grant?: string): Record<string, string> {
  return {
    FILECOIN_CONFIG_DIR: join(work, 'filecoin'),
    FILECOIN_API_URL: API,
    FILECOIN_SESSION_KEY: SESSION_KEY,
    FILECOIN_ROOT_ADDRESS: OWNER,
    ...(grant == null ? {} : { FILECOIN_GRANT: grant }),
  }
}

/** Run the CLI in process and return the contract-checked JSON result. */
async function run(
  args: string[],
  env: Record<string, string>
): Promise<Record<string, unknown>> {
  return assertContract(await invoke(cli, args, { env }))
}

/** An outer CAR: `encrypted.fee` packed as one UnixFS file. */
type Outer = {
  car: string
  bytes: Uint8Array
  rootCid: string
  pieceCid: string
}

/** Pack an envelope as the outer CAR that `put` uploads. */
async function outer(envelope: Uint8Array, name: string): Promise<Outer> {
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
    rootCid: rootCid.toString(),
    pieceCid: hasher.finalize().toString(),
  }
}

/** Encrypt `path` as `put --encrypt` does, with a Grant for GROUP_KEY. */
async function encryptPath(path: string, grant: string): Promise<Uint8Array> {
  const source = await inspectEncrypted(path)
  const plan = await planEncrypted(source, undefined, 'calibration')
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
    group: undefined,
    network: 'calibration',
  })
  return new Uint8Array(await readFile(staged.path))
}

/** Save an encrypted resource for `ref` whose copy is on the mocked provider. */
function saveEncrypted(ref: string, kind: 'file' | 'folder', upload: Outer) {
  const db = openDatabase(join(work, 'filecoin'))
  saveResource(db, {
    ref,
    kind,
    name: 'encrypted.fee',
    encrypted: true,
    chainId: String(CALIBRATION),
    payer: OWNER,
    pieceCid: upload.pieceCid,
    rootCid: upload.rootCid,
    size: upload.bytes.length,
    copies: [{ providerId: '9', dataSetId: '2', pieceId: '0', serviceURL: SP }],
    status: 'active',
    createdAt: '2026-12-05T00:00:00.000Z',
  })
  db.close()
}

/**
 * Serve each upload's outer DAG at `/ipfs/{rootCid}`, and send bare CIDs from
 * filecoin-api `/get` to the provider. `seen` records each request.
 */
function provider(uploads: Outer[], seen: string[] = []) {
  return [
    http.get(`${SP}/ipfs/:cid`, async ({ params }) => {
      seen.push(`ipfs ${params.cid}`)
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
    http.get(`${API}/get/:cid`, ({ params }) => {
      seen.push(`api ${params.cid}`)
      return HttpResponse.redirect(`${SP}/ipfs/${params.cid}`, 302)
    }),
  ]
}

/** The entries of `dir`, to check that a failed get left nothing behind. */
const entries = (dir: string) => readdir(dir).then((names) => names.sort())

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

  test('replaces an existing file only with --force, and never a folder', async () => {
    server.use(...provider([memo, plans]))
    await writeFile(join(cwd, 'memo.txt'), 'old')
    const refused = await run(['get', memo.rootCid], envWith(grant))
    assert.equal((refused.error as { code: string }).code, 'output_exists')
    assert.equal(await readFile(join(cwd, 'memo.txt'), 'utf8'), 'old')

    const forced = await run(['get', memo.rootCid, '--force'], envWith(grant))
    assert.ok(forced.data, JSON.stringify(forced))
    assert.equal(
      await readFile(join(cwd, 'memo.txt'), 'utf8'),
      'a private memo\n'
    )

    await mkdir(join(cwd, 'secret-plans'))
    const folder = await run(['get', 'res_plans', '--force'], envWith(grant))
    assert.equal((folder.error as { code: string }).code, 'output_exists')
    assert.deepEqual(await entries(join(cwd, 'secret-plans')), [])
    assert.deepEqual(await entries(cwd), ['memo.txt', 'secret-plans'])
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
    await writeFile(join(cwd, 'memo.txt'), 'old')
    await chmod(join(cwd, 'memo.txt'), 0o600)
    const result = await run(['get', memo.rootCid, '--force'], envWith(grant))
    const error = result.error as { code: string }
    assert.equal(error.code, 'verification_failed', JSON.stringify(result))
    assert.equal(await readFile(join(cwd, 'memo.txt'), 'utf8'), 'old')
    assert.deepEqual(await entries(cwd), ['memo.txt'])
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
        'filecoin login --network calibration --encrypt'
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

  test('get <PieceCID> of an encrypted ref returns the stored CAR', async () => {
    server.use(
      http.get(`${SP}/piece/:cid`, () => new HttpResponse(plans.bytes))
    )
    const output = join(cwd, 'stored.car')
    const result = await run(
      ['get', plans.pieceCid, '--output', output],
      envWith()
    )
    assert.ok(result.data, JSON.stringify(result))
    assert.deepEqual(new Uint8Array(await readFile(output)), plans.bytes)
  })
})
