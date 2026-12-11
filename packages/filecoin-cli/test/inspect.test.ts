/**
 * Runs `filecoin inspect` in process against filecoin-api responses mocked
 * with msw, which intercepts `globalThis.fetch`. Unmocked requests fail the
 * test, so every case also proves which requests the command sends.
 *
 * @see https://mswjs.io/docs/api/setup-server
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  Piece as ApiPiece,
  DataSet,
  PieceWithDataSet,
} from '@filecoin-project/api-client'
import { toCidV1 } from '@filecoin-project/unixfs/cid'
import { invoke } from 'clipact/testing'
import { HttpResponse, http } from 'msw'
import { cli } from '../src/cli.ts'
import type { Resource } from '../src/state/resources.ts'
import {
  API,
  apiPiece,
  OTHER,
  pieceCidOf,
  ROOT,
  rootCidOf,
  setupApiTest,
} from './api-harness.ts'

const { server, env, run, saveTestResource } = setupApiTest()

/** Save a folder resource in local state with one copy. */
function saveFolder(
  ref: string,
  pieceCid: string,
  rootCid: string,
  dataSetId: string,
  pieceId: string
): Resource {
  return saveTestResource({
    ref,
    pieceCid,
    rootCid,
    copies: [
      {
        providerId: '9',
        dataSetId,
        pieceId,
        serviceUrl: 'https://calib.ezpdpz.net',
      },
    ],
  })
}

/** Answer `/pieces` with `data` and record each request's query. */
function mockPieces(data: PieceWithDataSet[]): Record<string, string>[] {
  const seen: Record<string, string>[] = []
  server.use(
    http.get(`${API}/v1/calibration/pieces`, ({ request }) => {
      seen.push(Object.fromEntries(new URL(request.url).searchParams))
      return HttpResponse.json({ data, nextCursor: null })
    })
  )
  return seen
}

/** filecoin-api `/get` URL of `cid`. */
const getUrl = (cid: string, browser = false) =>
  `${API}/get/${cid}?network=calibration${browser ? '&browser=true' : ''}`

test('inspect <ref> shows the resource and every indexed piece with its PieceCID', async () => {
  const pieceCid = pieceCidOf('site')
  const rootCid = (await rootCidOf('site')).toString()
  const resource = saveFolder('res_site', pieceCid, rootCid, '100', '0')
  const metadata = { name: 'site', ipfsRootCID: rootCid }
  const seen = mockPieces([
    apiPiece('101', '4', { pieceCid: pieceCid, metadata }),
    apiPiece('100', '0', { pieceCid: pieceCid, metadata, removed: true }),
  ])
  const json = await run(['inspect', 'res_site'])
  assert.deepEqual(seen, [{ payer: ROOT, limit: '200', pieceCid }])
  const piece = (dataSetId: string, pieceId: string, removed: boolean) => ({
    dataSetId,
    pieceId,
    providerId: '9',
    pieceCid,
    rootCid,
    name: 'site',
    size: 2048,
    metadata,
    removed,
    addedAtBlock: '3000002',
    url: getUrl(rootCid, true),
  })
  assert.deepEqual(json, {
    data: {
      network: 'calibration',
      resource,
      pieces: [
        piece('101', '4', false),
        { ...piece('100', '0', true), resourceRef: 'res_site' },
      ],
      urls: { piece: getUrl(pieceCid), browser: getUrl(rootCid, true) },
    },
  })
})

test('inspect <ref> before the indexer has the put shows no pieces', async () => {
  const pieceCid = pieceCidOf('fresh')
  const rootCid = (await rootCidOf('fresh')).toString()
  saveFolder('res_fresh', pieceCid, rootCid, '110', '0')
  mockPieces([])
  const json = await run(['inspect', 'res_fresh'])
  const data = json.data as { resource: Resource; pieces: unknown[] }
  assert.equal(data.resource.ref, 'res_fresh')
  assert.deepEqual(data.pieces, [])

  const human = await invoke(cli, ['inspect', 'res_fresh'], {
    env,
    tty: true,
  })
  assert.match(human.stdout, /pieces: not indexed yet/)
})

test('inspect <dataSetId>/<pieceId> reads the piece and its data set', async () => {
  const pieceCid = pieceCidOf('pair')
  const rootCid = (await rootCidOf('pair')).toString()
  const resource = saveFolder('res_pair', pieceCid, rootCid, '120', '3')
  const piece: ApiPiece = {
    dataSetId: '120',
    pieceId: '3',
    pieceCid,
    rootCid,
    size: 2048,
    metadata: { name: 'site', ipfsRootCID: rootCid },
    removed: false,
    addedAtBlock: '3000002',
    removedAtBlock: null,
    updatedAtBlock: '3000002',
  }
  let payer = ROOT
  server.use(
    http.get(`${API}/v1/calibration/data-sets/120/pieces/3`, () =>
      HttpResponse.json({ data: piece })
    ),
    http.get(`${API}/v1/calibration/data-sets/120`, () =>
      HttpResponse.json({
        data: { dataSetId: '120', payer, providerId: '9' } as DataSet,
      })
    )
  )
  const json = await run(['inspect', '120/3'])
  const data = json.data as {
    resource: Resource
    pieces: { providerId: string; resourceRef: string }[]
    urls: unknown
  }
  assert.deepEqual(data.resource, resource)
  assert.equal(data.pieces[0]?.providerId, '9')
  assert.equal(data.pieces[0]?.resourceRef, 'res_pair')
  assert.deepEqual(data.urls, {
    piece: getUrl(pieceCid),
    browser: getUrl(rootCid, true),
  })

  payer = OTHER
  const foreign = await run(['inspect', '120/3'])
  assert.equal((foreign.error as { code: string }).code, 'not_found')
  assert.deepEqual(foreign.next, [
    {
      by: 'agent',
      command: 'filecoin inspect res_pair',
      description: 'Inspect the managed resource stored as this piece',
    },
  ])
})

test('inspect <pieceCid> of a piece stored elsewhere has no resource', async () => {
  const pieceCid = pieceCidOf('elsewhere')
  const seen = mockPieces([
    apiPiece('130', '1', {
      pieceCid: pieceCid,
      metadata: { name: 'notes.txt' },
    }),
  ])
  const json = await run(['inspect', pieceCid])
  assert.deepEqual(seen, [{ payer: ROOT, limit: '200', pieceCid }])
  const data = json.data as Record<string, unknown>
  assert.equal(data.resource, undefined)
  assert.equal((data.pieces as unknown[]).length, 1)
  assert.deepEqual(data.urls, {
    piece: getUrl(pieceCid),
    browser: getUrl(pieceCid, true),
  })
})

test('inspect <rootCid> searches the ipfsRootCID metadata in CIDv1', async () => {
  const root = await rootCidOf('root')
  const [a, b] = [pieceCidOf('root-a'), pieceCidOf('root-b')]
  const metadata = { ipfsRootCID: root.toString() }
  const seen = mockPieces([
    apiPiece('140', '0', { pieceCid: a, metadata }),
    apiPiece('141', '0', { pieceCid: a, metadata }),
  ])
  const json = await run(['inspect', toCidV1(root).toString()])
  assert.deepEqual(seen, [
    { payer: ROOT, limit: '200', rootCid: root.toString() },
  ])
  assert.deepEqual((json.data as { urls: unknown }).urls, {
    piece: getUrl(a),
    browser: getUrl(root.toString(), true),
  })

  mockPieces([
    apiPiece('140', '0', { pieceCid: a, metadata }),
    apiPiece('142', '0', { pieceCid: b, metadata }),
  ])
  const ambiguous = await run(['inspect', root.toString()])
  assert.equal((ambiguous.error as { code: string }).code, 'invalid_input')
  assert.deepEqual(
    (ambiguous.next as { command: string }[]).map((n) => n.command),
    [`filecoin inspect ${a}`, `filecoin inspect ${b}`]
  )
})

test('inspect of a CID no piece matches is not_found', async () => {
  mockPieces([])
  const json = await run(['inspect', pieceCidOf('missing')])
  assert.equal((json.error as { code: string }).code, 'not_found')
  assert.match((json.error as { message: string }).message, /a few minutes/)
  assert.deepEqual(json.next, [
    {
      by: 'agent',
      command: 'filecoin ls',
      description: "List the wallet's stored pieces",
    },
  ])
})

test('inspect rejects a target that names nothing', async () => {
  const json = await run(['inspect', 'not-a-cid'])
  assert.equal((json.error as { code: string }).code, 'invalid_input')
})

test('inspect --check probes the piece URL of any target', async () => {
  const pieceCid = pieceCidOf('check')
  mockPieces([apiPiece('150', '0', { pieceCid: pieceCid })])
  const probed: string[] = []
  server.use(
    http.head(`${API}/get/:cid`, ({ request }) => {
      probed.push(request.url)
      return new HttpResponse(null, { status: 200 })
    })
  )
  const json = await run(['inspect', pieceCid, '--check'])
  const retrieval = (json.data as { retrieval: Record<string, unknown> })
    .retrieval
  assert.deepEqual(probed, [getUrl(pieceCid)])
  assert.equal(retrieval.state, 'ready')
  assert.equal(retrieval.status, 200)
})
