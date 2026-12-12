/**
 * Runs `filecoin get` in process against providers and filecoin-api mocked
 * with msw, which intercepts `globalThis.fetch`. Unmocked requests fail the
 * test, so every case also proves where `get` downloads from.
 *
 * @see https://mswjs.io/docs/api/setup-server
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import type { Hex } from 'viem'
import { afterAll, afterEach, beforeAll, test } from 'vitest'
import { DFS_CAR_ACCEPT } from '../src/storage/dag.ts'
import {
  API,
  asPiece,
  envWith,
  type PackedUpload,
  providerHandlers,
  runCli,
  SP,
  saveManaged,
} from './fixtures.ts'
import { packDirectory } from './helpers.ts'

const SESSION_KEY = `0x${'11'.repeat(32)}` as Hex
const ROOT = '0x1111111111111111111111111111111111111111' as Hex

const server = setupServer()

/** A packed folder: its source, CAR bytes, root CID and PieceCID. */
type Packed = PackedUpload & { dir: string }
let site: Packed
let work: string
let env: Record<string, string>

/** Create and pack a folder named `name` with a multi-chunk file. */
async function pack(name: string): Promise<Packed> {
  const dir = join(work, name)
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'index.html'), `<h1>${name}</h1>`)
  await writeFile(join(dir, 'assets', 'big.bin'), randomBytes(1_500_000))
  const car = join(work, `${name}.car`)
  const { rootCid } = await packDirectory(dir, car)
  const bytes = new Uint8Array(await readFile(car))
  return { dir, car, rootCid: rootCid.toString(), ...asPiece(bytes) }
}

beforeAll(async () => {
  // Not tempDir(): its cleanup would run when this hook ends.
  work = await mkdtemp(join(tmpdir(), 'filecoin-get-'))
  const configDir = join(work, 'filecoin')
  env = envWith(configDir, SESSION_KEY, { owner: ROOT })
  site = await pack('site')
  saveManaged(configDir, 'res_site', 'folder', site, {
    encrypted: false,
    name: 'site',
    payer: ROOT,
    dataSetId: '1',
  })
  server.listen({ onUnhandledFrame: 'error' })
})
afterEach(() => server.resetHandlers())
afterAll(async () => {
  server.close()
  await rm(work, { recursive: true, force: true })
})

/** Runs the CLI in process and returns the contract-checked JSON result. */
async function run(args: string[]): Promise<Record<string, unknown>> {
  return (await runCli(args, env)).json
}

/** Serve a folder's DAG at `/ipfs/{rootCid}` and its CAR at `/public/{pieceCid}`. */
function provider(seen: string[], packed: Packed = site) {
  return providerHandlers([packed], {
    includePublic: true,
    includeApi: false,
    onIpfs: (_cid, request) =>
      seen.push(`ipfs ${request.headers.get('accept')}`),
    onPublic: () => seen.push('piece'),
  })
}

test('get <ref> of a folder streams its root from the provider /ipfs', async () => {
  const seen: string[] = []
  server.use(...provider(seen))
  const output = join(work, 'by-ref')
  const result = await run(['get', 'res_site', '--output', output])
  assert.ok(result.data, JSON.stringify(result))
  const data = result.data as Record<string, unknown>
  assert.equal(data.kind, 'folder')
  assert.equal(data.rootCid, site.rootCid)
  assert.equal(data.pieceCid, site.pieceCid)
  assert.equal(data.files, 2)
  // The bytes written: index.html and big.bin, not the CAR.
  assert.equal(data.size, '<h1>site</h1>'.length + 1_500_000)
  assert.equal(data.url, `${SP}/ipfs/${site.rootCid}`)
  assert.deepEqual(seen, [`ipfs ${DFS_CAR_ACCEPT}`])
  assert.deepEqual(
    await readFile(join(output, 'assets', 'big.bin')),
    await readFile(join(site.dir, 'assets', 'big.bin'))
  )
})

test('get <rootCid> of a managed folder uses its saved provider', async () => {
  const seen: string[] = []
  server.use(...provider(seen))
  const output = join(work, 'by-root')
  const result = await run(['get', site.rootCid, '--output', output])
  assert.ok(result.data, JSON.stringify(result))
  assert.equal((result.data as { kind: string }).kind, 'folder')
  assert.deepEqual(seen, [`ipfs ${DFS_CAR_ACCEPT}`])
})

test('get <pieceCid> of a managed folder writes the stored CAR', async () => {
  const seen: string[] = []
  server.use(...provider(seen))
  const output = join(work, 'by-piece.car')
  const result = await run(['get', site.pieceCid, '--output', output])
  assert.ok(result.data, JSON.stringify(result))
  const data = result.data as Record<string, unknown>
  assert.equal(data.kind, 'file')
  assert.equal(data.ref, 'res_site')
  assert.equal(data.rootCid, undefined)
  assert.equal(data.size, site.bytes.length)
  assert.deepEqual(seen, ['piece'])
  assert.deepEqual(new Uint8Array(await readFile(output)), site.bytes)
})

test('get <ref> reports a root Curio has not indexed as retryable', async () => {
  server.use(
    http.get(`${SP}/ipfs/:cid`, () => new HttpResponse(null, { status: 404 }))
  )
  const result = await run(['get', 'res_site', '--output', join(work, 'nope')])
  assert.ok(result.error, JSON.stringify(result))
  const error = result.error as Record<string, unknown>
  assert.equal(error.code, 'not_found')
  assert.equal(error.retryable, true)
  assert.equal(error.retryAfterSeconds, 60)
  const next = result.next as { command?: string }[]
  assert.ok(
    next.some((step) => step.command === `filecoin get ${site.pieceCid}`)
  )
})

test('get <CID> outside local state resolves through filecoin-api', async () => {
  const other = await pack('other')
  const { rootCid } = other
  const seen: string[] = []
  server.use(
    ...provider(seen, other),
    http.get(`${API}/get/:cid`, ({ request, params }) => {
      const url = new URL(request.url)
      seen.push(`api ${params.cid} ${url.searchParams.get('network')}`)
      const kind = params.cid === other.pieceCid ? 'public' : 'ipfs'
      return HttpResponse.redirect(`${SP}/${kind}/${params.cid}`, 302)
    })
  )
  const output = join(work, 'unmanaged')
  const result = await run(['get', rootCid, '--output', output])
  assert.ok(result.data, JSON.stringify(result))
  const data = result.data as Record<string, unknown>
  assert.equal(data.kind, 'folder')
  assert.equal(data.rootCid, rootCid)
  assert.equal(data.ref, undefined)
  assert.deepEqual(seen, [
    `api ${rootCid} calibration`,
    `ipfs ${DFS_CAR_ACCEPT}`,
  ])

  seen.length = 0
  const pieceOutput = join(work, 'unmanaged.car')
  const piece = await run(['get', other.pieceCid, '--output', pieceOutput])
  assert.ok(piece.data, JSON.stringify(piece))
  assert.deepEqual(seen, [`api ${other.pieceCid} calibration`, 'piece'])
  assert.deepEqual(new Uint8Array(await readFile(pieceOutput)), other.bytes)
})

test('get <unknown CID> is not_found when filecoin-api has no provider', async () => {
  server.use(
    http.get(`${API}/get/:cid`, () =>
      HttpResponse.json({ error: 'not found' }, { status: 404 })
    )
  )
  const cid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
  const result = await run(['get', cid, '--output', join(work, 'missing')])
  assert.ok(result.error, JSON.stringify(result))
  assert.equal((result.error as { code: string }).code, 'not_found')
})

test('get refuses an existing output before any request', async () => {
  const seen: string[] = []
  server.use(...provider(seen))

  const existingFile = join(work, 'existing-file')
  await writeFile(existingFile, 'keep')
  const result = await run(['get', 'res_site', '--output', existingFile])
  assert.equal((result.error as { code: string }).code, 'output_exists')
  assert.deepEqual(result.next, [
    { by: 'agent', description: 'Choose another path with --output' },
    {
      by: 'user',
      description: 'Delete or move the existing path if you want to reuse it',
    },
  ])
  assert.deepEqual(seen, [])
  assert.equal(await readFile(existingFile, 'utf8'), 'keep')
})
