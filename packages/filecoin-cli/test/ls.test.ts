/**
 * Runs `filecoin ls` in process against filecoin-api responses mocked with
 * msw, which intercepts `globalThis.fetch`. Unmocked requests fail the test,
 * so every case also proves which requests the command sends.
 *
 * @see https://mswjs.io/docs/api/setup-server
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HttpResponse, http } from 'msw'
import { API, apiPiece, ROOT, setupApiTest } from './api-harness.ts'

const { server, run, saveTestResource } = setupApiTest()

test("ls asks filecoin-api for the payer's live pieces and links local refs", async () => {
  saveTestResource({
    ref: 'res_site',
    pieceCid: 'bafkzcibpiece39723x0',
    rootCid: 'bafyroot',
    copies: [
      {
        providerId: '9',
        dataSetId: '39723',
        pieceId: '0',
        serviceURL: 'https://calib.ezpdpz.net',
      },
      {
        providerId: '4',
        dataSetId: '39724',
        pieceId: '5',
        serviceURL: 'https://other.example',
      },
    ],
  })
  const seen: URL[] = []
  server.use(
    http.get(`${API}/v1/calibration/pieces`, ({ request }) => {
      seen.push(new URL(request.url))
      return HttpResponse.json({
        data: [
          apiPiece('39724', '5', {
            providerId: '4',
            metadata: { name: 'site', ipfsRootCID: 'bafyroot' },
          }),
          apiPiece('39723', '1', { metadata: { name: 'notes.txt' } }),
          apiPiece('39723', '0', {
            metadata: { name: 'site', ipfsRootCID: 'bafyroot' },
          }),
          apiPiece('39700', '3', { pieceCid: null, size: null }),
        ],
        nextCursor: 'next-page',
      })
    })
  )
  const json = await run(['ls', '--limit', '4'])
  assert.deepEqual(
    Object.fromEntries(seen[0]?.searchParams ?? []),
    { payer: ROOT, limit: '4', removed: 'false' },
    'query'
  )
  const browser = (cid: string) =>
    `${API}/get/${cid}?network=calibration&browser=true`
  assert.deepEqual(json, {
    data: {
      network: 'calibration',
      pieces: [
        {
          dataSetId: '39724',
          pieceId: '5',
          providerId: '4',
          pieceCid: 'bafkzcibpiece39724x5',
          rootCid: 'bafyroot',
          name: 'site',
          rawSize: '2048',
          metadata: { name: 'site', ipfsRootCID: 'bafyroot' },
          removed: false,
          addedAtBlock: '3000002',
          url: browser('bafyroot'),
          resourceRef: 'res_site',
        },
        {
          dataSetId: '39723',
          pieceId: '1',
          providerId: '9',
          pieceCid: 'bafkzcibpiece39723x1',
          name: 'notes.txt',
          rawSize: '2048',
          metadata: { name: 'notes.txt' },
          removed: false,
          addedAtBlock: '3000002',
          url: browser('bafkzcibpiece39723x1'),
        },
        {
          dataSetId: '39723',
          pieceId: '0',
          providerId: '9',
          pieceCid: 'bafkzcibpiece39723x0',
          rootCid: 'bafyroot',
          name: 'site',
          rawSize: '2048',
          metadata: { name: 'site', ipfsRootCID: 'bafyroot' },
          removed: false,
          addedAtBlock: '3000002',
          url: browser('bafyroot'),
          resourceRef: 'res_site',
        },
        {
          dataSetId: '39700',
          pieceId: '3',
          providerId: '9',
          metadata: {},
          removed: false,
          addedAtBlock: '3000002',
        },
      ],
      nextCursor: 'next-page',
    },
  })
})

test('ls passes --provider, --cursor, and --all through', async () => {
  const seen: URL[] = []
  server.use(
    http.get(`${API}/v1/calibration/pieces`, ({ request }) => {
      seen.push(new URL(request.url))
      return HttpResponse.json({ data: [], nextCursor: null })
    })
  )
  const json = await run(['ls', '--provider', '9', '--cursor', 'abc', '--all'])
  assert.deepEqual(Object.fromEntries(seen[0]?.searchParams ?? []), {
    payer: ROOT,
    limit: '20',
    cursor: 'abc',
    providerId: '9',
  })
  assert.deepEqual(json, { data: { network: 'calibration', pieces: [] } })
})

test('ls gives an encrypted copy the PieceCID link of its stored bytes, not the browser one', async () => {
  saveTestResource({
    ref: 'res_sealed',
    name: 'encrypted.fee',
    encrypted: true,
    pieceCid: 'bafkzcibpiece50000x0',
    rootCid: 'bafysealed',
    copies: [
      {
        providerId: '9',
        dataSetId: '50000',
        pieceId: '0',
        serviceURL: 'https://calib.ezpdpz.net',
      },
    ],
    createdAt: '2026-12-05T00:00:00.000Z',
  })
  server.use(
    http.get(`${API}/v1/calibration/pieces`, () =>
      HttpResponse.json({
        data: [
          apiPiece('50000', '0', {
            metadata: { name: 'encrypted.fee', ipfsRootCID: 'bafysealed' },
          }),
        ],
        nextCursor: null,
      })
    )
  )
  const json = await run(['ls'])
  const pieces = (json.data as { pieces: Record<string, unknown>[] }).pieces
  assert.equal(pieces[0]?.resourceRef, 'res_sealed')
  assert.equal(pieces[0]?.rootCid, 'bafysealed')
  assert.equal(
    pieces[0]?.url,
    `${API}/get/bafkzcibpiece50000x0?network=calibration`
  )
})
