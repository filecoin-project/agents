/**
 * Runs `filecoin datasets` in process against filecoin-api responses mocked
 * with msw, which intercepts `globalThis.fetch`. Unmocked requests fail the
 * test, so every case also proves which requests a command sends.
 *
 * @see https://mswjs.io/docs/api/setup-server
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DataSet, Piece, Provider } from '@filecoin-project/api-client'
import { HttpResponse, http } from 'msw'
import { API, apiPiece, OTHER, ROOT, setupApiTest } from './api-harness.ts'

const { server, run, saveTestResource } = setupApiTest()

/** A filecoin-api data set with the indexer's nulls where it has no value. */
function apiDataSet(overrides: Partial<DataSet> = {}): DataSet {
  return {
    dataSetId: '39723',
    providerId: '9',
    payer: ROOT,
    source: 'filecoin-cli',
    metadata: { source: 'filecoin-cli', withIPFSIndexing: '' },
    withCdn: false,
    withIpfsIndexing: true,
    pdpEndEpoch: '0',
    pdpRailId: '120',
    cacheMissRailId: null,
    cdnRailId: null,
    deleted: false,
    createdAtBlock: '3000000',
    updatedAtBlock: '3000001',
    ...overrides,
  }
}

/** A filecoin-api provider. */
const provider: Provider = {
  providerId: '9',
  address: '0x9999999999999999999999999999999999999999',
  name: 'ezpdpz-calib',
  serviceUrl: 'https://calib.ezpdpz.net',
  active: true,
  pdpProductActive: true,
  approved: true,
  endorsed: false,
  createdAtBlock: '1',
  updatedAtBlock: '1',
} as Provider

/** Mocks the data set, piece, and provider routes of one data set. */
function mockDataSet(dataSet: DataSet, pieces: Piece[], seen: URL[] = []) {
  server.use(
    http.get(`${API}/v1/calibration/data-sets/${dataSet.dataSetId}`, () =>
      HttpResponse.json({ data: dataSet })
    ),
    http.get(
      `${API}/v1/calibration/data-sets/${dataSet.dataSetId}/pieces`,
      ({ request }) => {
        seen.push(new URL(request.url))
        return HttpResponse.json({ data: pieces, nextCursor: 'p2' })
      }
    ),
    http.get(`${API}/v1/calibration/providers/9`, () =>
      HttpResponse.json({ data: provider })
    )
  )
}

test("datasets ls asks filecoin-api for the payer's live data sets", async () => {
  const seen: URL[] = []
  server.use(
    http.get(`${API}/v1/calibration/data-sets`, ({ request }) => {
      seen.push(new URL(request.url))
      return HttpResponse.json({
        data: [
          apiDataSet(),
          apiDataSet({
            dataSetId: '39700',
            providerId: null,
            source: null,
            metadata: null,
            withIpfsIndexing: false,
            pdpEndEpoch: '3100000',
          }),
        ],
        nextCursor: 'next-page',
      })
    })
  )
  const json = await run(['datasets', 'ls', '--limit', '2'])
  assert.deepEqual(
    Object.fromEntries(seen[0]?.searchParams ?? []),
    { payer: ROOT, limit: '2', deleted: 'false' },
    'query'
  )
  assert.deepEqual(json, {
    data: {
      network: 'calibration',
      dataSets: [
        {
          dataSetId: '39723',
          providerId: '9',
          source: 'filecoin-cli',
          withIpfsIndexing: true,
          withCdn: false,
          metadata: { source: 'filecoin-cli', withIPFSIndexing: '' },
          pdpRailId: '120',
          deleted: false,
          createdAtBlock: '3000000',
        },
        {
          dataSetId: '39700',
          withIpfsIndexing: false,
          withCdn: false,
          metadata: {},
          pdpRailId: '120',
          pdpEndEpoch: '3100000',
          deleted: false,
          createdAtBlock: '3000000',
        },
      ],
      nextCursor: 'next-page',
    },
  })
})

test('datasets ls passes --provider, --cursor, and --all through', async () => {
  const seen: URL[] = []
  server.use(
    http.get(`${API}/v1/calibration/data-sets`, ({ request }) => {
      seen.push(new URL(request.url))
      return HttpResponse.json({ data: [], nextCursor: null })
    })
  )
  const json = await run([
    'datasets',
    'ls',
    '--provider',
    '9',
    '--cursor',
    'abc',
    '--all',
  ])
  assert.deepEqual(Object.fromEntries(seen[0]?.searchParams ?? []), {
    payer: ROOT,
    limit: '20',
    cursor: 'abc',
    providerId: '9',
  })
  assert.deepEqual(json, { data: { network: 'calibration', dataSets: [] } })
})

test('datasets inspect links pieces to managed resources', async () => {
  saveTestResource({
    ref: 'res_site',
    pieceCid: 'bafkzcibpiece0',
    rootCid: 'bafyroot',
  })
  const seen: URL[] = []
  mockDataSet(
    apiDataSet(),
    [
      apiPiece('39723', '0', { pieceCid: 'bafkzcibpiece0' }),
      apiPiece('39723', '1', { pieceCid: 'bafkzcibpiece1' }),
    ],
    seen
  )
  const json = await run(['datasets', 'inspect', '39723', '--limit', '2'])
  assert.deepEqual(Object.fromEntries(seen[0]?.searchParams ?? []), {
    limit: '2',
    removed: 'false',
  })
  const data = json.data as Record<string, unknown>
  assert.deepEqual(data.provider, {
    providerId: '9',
    name: 'ezpdpz-calib',
    serviceURL: 'https://calib.ezpdpz.net',
  })
  assert.equal((data.dataSet as Record<string, unknown>).pdpEndEpoch, undefined)
  assert.deepEqual(data.pieces, [
    {
      pieceId: '0',
      pieceCid: 'bafkzcibpiece0',
      rawSize: '2048',
      metadata: {},
      removed: false,
      addedAtBlock: '3000002',
      resourceRef: 'res_site',
    },
    {
      pieceId: '1',
      pieceCid: 'bafkzcibpiece1',
      rawSize: '2048',
      metadata: {},
      removed: false,
      addedAtBlock: '3000002',
    },
  ])
  assert.equal(data.nextCursor, 'p2')
})

test('datasets inspect --removed asks for removed pieces too', async () => {
  const seen: URL[] = []
  mockDataSet(apiDataSet(), [], seen)
  await run(['datasets', 'inspect', '39723', '--removed'])
  assert.equal(seen[0]?.searchParams.has('removed'), false)
})

test('datasets inspect of an unknown or foreign data set is not_found', async () => {
  server.use(
    http.get(`${API}/v1/calibration/data-sets/1`, () =>
      HttpResponse.json(
        { error: { code: 'not_found', message: 'Data set 1 not found' } },
        { status: 404 }
      )
    ),
    http.get(`${API}/v1/calibration/data-sets/1/pieces`, () =>
      HttpResponse.json({ data: [], nextCursor: null })
    )
  )
  const missing = await run(['datasets', 'inspect', '1'])
  assert.equal((missing.error as { code: string }).code, 'not_found')
  assert.deepEqual(missing.next, [
    {
      by: 'agent',
      command: 'filecoin datasets ls',
      description: "List the wallet's data sets",
    },
  ])

  mockDataSet(apiDataSet({ payer: OTHER }), [])
  const foreign = await run(['datasets', 'inspect', '39723'])
  assert.equal((foreign.error as { code: string }).code, 'not_found')
})

test('filecoin-api rate limits and outages are retryable', async () => {
  for (const [status, expected] of [
    [429, 'rate_limited'],
    [503, 'service_unavailable'],
  ] as const) {
    server.use(
      http.get(`${API}/v1/calibration/data-sets`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'try later' } },
          { status }
        )
      )
    )
    const json = await run(['datasets', 'ls'])
    const error = json.error as { code: string; retryable: boolean }
    assert.equal(error.code, expected, `HTTP ${status}`)
    assert.equal(error.retryable, true, `HTTP ${status}`)
  }
})

test('an unreachable filecoin-api is service_unavailable', async () => {
  server.use(
    http.get(`${API}/v1/calibration/data-sets`, () => HttpResponse.error())
  )
  const json = await run(['datasets', 'ls'])
  assert.equal((json.error as { code: string }).code, 'service_unavailable')
})
