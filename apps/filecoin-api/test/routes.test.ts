import { describe, expect, it, vi } from 'vitest'
import type { Row } from '../src/db.ts'
import { fakeLimiter, rows, testApp } from './helpers.ts'

/** One request per data route, under `/v1`, with a row its query returns. */
const DATA_ROUTES: [string, Row][] = [
  ['/v1/calibration/status', rows.checkpoint],
  ['/v1/calibration/providers/2', rows.provider],
  [
    '/v1/calibration/data-sets?payer=0x480c51fe9fc90e01fa742c51300cc29e151a71cd',
    rows.dataSet,
  ],
  ['/v1/calibration/data-sets/14015', rows.dataSet],
  ['/v1/calibration/data-sets/1/pieces?removed=false', rows.piece],
  ['/v1/calibration/data-sets/1/pieces/0', rows.piece],
  [
    `/v1/calibration/pieces?pieceCid=${rows.piece.cid}`,
    { ...rows.piece, ...rows.dataSet, data_set_id: '1' },
  ],
  ['/v1/calibration/rails?state=active', rows.rail],
  ['/v1/calibration/rails/12818', rows.rail],
  ['/v1/calibration/rails/12818/settlements', rows.settlement],
  ['/v1/calibration/session-keys?active=true', rows.sessionKey],
  ['/v1/calibration/session-keys/history', rows.sessionKeyEvent],
]

describe('rest routes', () => {
  it('serves the index without the database', async () => {
    const { request, fake } = testApp()
    expect((await request('/')).status).toBe(200)
    expect(fake.queries).toHaveLength(0)
  })

  it('links the index to the OpenAPI document and the docs', async () => {
    const { request } = testApp()
    const link = (await request('/')).headers.get('link')
    expect(link).toContain('</openapi.json>; rel="service-desc"')
    expect(link).toContain('</docs>; rel="service-doc"')
  })

  it('names the versioned data route prefix in the index', async () => {
    const { request } = testApp()
    const body = (await (await request('/')).json()) as { api: string }
    expect(body.api).toBe('/v1/{network}')
  })

  it('lists providers with pagination and cache headers', async () => {
    const { request, fake } = testApp(() => [
      rows.provider,
      { ...rows.provider, provider_id: '1' },
    ])
    const res = await request('/v1/calibration/providers?limit=1&approved=true')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBeNull()
    expect(res.headers.get('x-request-id')).toBeTruthy()
    expect(res.headers.get('server-timing')).toContain('db;dur=')
    const body = (await res.json()) as {
      data: { providerId: string }[]
      nextCursor: string
    }
    expect(body.data).toEqual([
      expect.objectContaining({ providerId: '2', approved: true }),
    ])
    expect(fake.queries[0]?.params).toEqual([true, 2])
    expect(fake.closed).toBe(1)

    await request(`/v1/calibration/providers?limit=1&cursor=${body.nextCursor}`)
    expect(fake.queries[1]?.text).toContain('provider_id < $1::bigint')
    expect(fake.queries[1]?.params).toEqual(['2', 2])
  })

  it('defaults list routes to 20 rows', async () => {
    const { request, fake } = testApp(() => [rows.provider])
    const res = await request('/v1/calibration/providers')
    expect(res.status).toBe(200)
    expect(fake.queries[0]?.params).toEqual([21])
  })

  it.each(DATA_ROUTES)('GET %s', async (path, row) => {
    const { request } = testApp(() => [row])
    const res = await request(path)
    expect(res.status).toBe(200)
    const { data } = (await res.json()) as { data: unknown }
    expect(data).toBeTruthy()
  })

  // Released CLIs, API clients and plugins call the paths from before /v1.
  it.each(DATA_ROUTES)(
    'serves %s at its unversioned alias',
    async (path, row) => {
      const { request, fake } = testApp(() => [row])
      const alias = await request(path.replace(/^\/v1/, ''))
      const versioned = await request(path)
      expect(alias.status).toBe(200)
      expect(alias.headers.get('ratelimit-policy')).toBe(
        versioned.headers.get('ratelimit-policy')
      )
      expect(await alias.json()).toEqual(await versioned.json())
      expect(fake.queries[0]).toEqual(fake.queries[1])
      expect(fake.closed).toBe(2)
    }
  )

  it('returns 404 unknown_network for an unknown network alias', async () => {
    const { request } = testApp()
    const res = await request('/filecoin/providers')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({
      error: { code: 'unknown_network' },
    })
  })

  it('maps rails to the API shape', async () => {
    const { request } = testApp(() => [rows.rail])
    const { data } = (await (
      await request('/v1/calibration/rails/12818')
    ).json()) as {
      data: Record<string, unknown>
    }
    expect(data).toMatchObject({
      railId: '12818',
      state: 'active',
      decimals: 18,
      paymentRate: '0.000000694444444444',
      fixedLockup: '0',
      totalSettledAmount: '0.466167361110812764',
      createdAt: new Date(1770396420 * 1000).toISOString(),
    })
  })

  it('keeps base units for a token it does not know', async () => {
    const { request } = testApp(() => [
      { ...rows.rail, token: '0x1111111111111111111111111111111111111111' },
    ])
    const { data } = (await (
      await request('/v1/calibration/rails/12818')
    ).json()) as {
      data: Record<string, unknown>
    }
    expect(data).toMatchObject({
      decimals: null,
      paymentRate: '694444444444',
      totalSettledAmount: '466167361110812764',
    })
  })

  it('maps pieces with their root CID and size', async () => {
    const { request } = testApp(() => [rows.piece])
    const { data } = (await (
      await request('/v1/calibration/data-sets/1/pieces/0')
    ).json()) as {
      data: Record<string, unknown>
    }
    expect(data).toMatchObject({
      pieceCid: rows.piece.cid,
      rootCid: rows.piece.ipfs_root_cid,
      size: 9445754,
    })
    expect(data).not.toHaveProperty('cid')
    expect(data).not.toHaveProperty('rawSize')
  })

  it('maps session keys to root and session addresses with ISO expiry', async () => {
    const { request } = testApp(() => [rows.sessionKey])
    const { data } = (await (
      await request('/v1/calibration/session-keys')
    ).json()) as {
      data: Record<string, unknown>[]
    }
    expect(data[0]).toMatchObject({
      rootAddress: rows.sessionKey.identity,
      sessionAddress: rows.sessionKey.signer,
      expiresAt: new Date(1789746124 * 1000).toISOString(),
      permissions: [
        { name: 'addPieces', expiresAt: '2026-09-18T15:42:04.000Z' },
        { name: null, expiresAt: null },
      ],
    })
  })

  it('maps piece lookups with payer and provider', async () => {
    const { request, fake } = testApp(() => [
      { ...rows.piece, payer: rows.dataSet.payer, provider_id: '2' },
    ])
    const res = await request(
      '/v1/calibration/pieces?payer=0x480C51FE9FC90E01FA742C51300CC29E151A71CD'
    )
    const { data } = (await res.json()) as { data: Record<string, unknown>[] }
    expect(data[0]).toMatchObject({
      payer: rows.dataSet.payer,
      providerId: '2',
    })
    // The Address schema lowercases input before it reaches the query.
    expect(fake.queries[0]?.params[0]).toBe(rows.dataSet.payer)
  })

  it('queries pieces by the canonical PieceCID v2 string', async () => {
    const { request, fake } = testApp(() => [])
    const hex =
      '0x015591202586bdb70313ae7192454f8e556bf57b22b63b61a6313924334ed80f257e47291a377d351b3e'
    const res = await request(`/v1/calibration/pieces?pieceCid=${hex}`)
    expect(res.status).toBe(200)
    expect(fake.queries[0]?.params[0]).toBe(rows.piece.cid)
  })

  it('queries pieces by the base32 CIDv1 of an IPFS root CID', async () => {
    const { request, fake } = testApp(() => [])
    const res = await request(
      '/v1/calibration/pieces?rootCid=QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
    )
    expect(res.status).toBe(200)
    expect(fake.queries[0]?.text).toContain('p.ipfs_root_cid = $1')
    expect(fake.queries[0]?.params[0]).toBe(
      'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34'
    )
  })

  it('filters piece routes with literal removed predicates', async () => {
    const { request, fake } = testApp(() => [])
    const payer = rows.dataSet.payer
    expect(
      (await request('/v1/calibration/data-sets/77/pieces?removed=false'))
        .status
    ).toBe(200)
    expect(
      (await request('/v1/calibration/data-sets/77/pieces?removed=true')).status
    ).toBe(200)
    expect(
      (await request(`/v1/calibration/pieces?payer=${payer}&removed=false`))
        .status
    ).toBe(200)
    expect(
      (await request(`/v1/calibration/pieces?payer=${payer}&removed=true`))
        .status
    ).toBe(200)

    expect(fake.queries[0]?.text).toContain(
      'where p.data_set_id = $1::bigint and not p.removed'
    )
    expect(fake.queries[0]?.params).toEqual(['77', 21])
    expect(fake.queries[1]?.text).toContain(
      'where p.data_set_id = $1::bigint and p.removed'
    )
    expect(fake.queries[1]?.params).toEqual(['77', 21])
    expect(fake.queries[2]?.text).toContain('where not p.removed and')
    expect(fake.queries[2]?.params).toEqual([payer, 21])
    expect(fake.queries[3]?.text).toContain('where p.removed and')
    expect(fake.queries[3]?.params).toEqual([payer, 21])
  })

  it('names legacy v1 PieceCIDs in the error', async () => {
    const { request } = testApp()
    const res = await request(
      '/v1/calibration/pieces?pieceCid=baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq'
    )
    const { error } = (await res.json()) as { error: { message: string } }
    expect(error.message).toContain(
      'Legacy v1 PieceCIDs are not supported, use v2'
    )
  })

  it('lowercases checksummed provider addresses and payees', async () => {
    const { request } = testApp(() => [
      {
        ...rows.provider,
        provider_address: '0x658e67B13F814fa48af1cd0b5695B158E596822E',
        payee: '0x6BDe9De4171E493C18AE1EA045bc37726767820C',
      },
    ])
    const { data } = (await (
      await request('/v1/mainnet/providers/37')
    ).json()) as { data: { address: string; payee: string | null } }
    expect(data.address).toBe('0x658e67b13f814fa48af1cd0b5695b158e596822e')
    expect(data.payee).toBe('0x6bde9de4171e493c18ae1ea045bc37726767820c')
  })

  it('filters providers by payee and address', async () => {
    const { request, fake } = testApp(() => [rows.provider])
    const res = await request(
      '/v1/calibration/providers?payee=0x6BDe9De4171E493C18AE1EA045bc37726767820C'
    )
    expect(res.status).toBe(200)
    expect(fake.queries[0]?.text).toContain('lower(payee) = $1')
    expect(fake.queries[0]?.params[0]).toBe(
      '0x6bde9de4171e493c18ae1ea045bc37726767820c'
    )
  })

  it('returns 404 for missing resources', async () => {
    const { request } = testApp(() => [])
    const res = await request('/v1/calibration/rails/999')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({
      error: { code: 'not_found', message: 'Rail 999 not found' },
    })
  })

  it.each([
    ['/v1/calibration/pieces', 'invalid_request'],
    ['/v1/calibration/pieces?pieceCid=notacid', 'invalid_request'],
    [
      '/v1/calibration/pieces?pieceCid=baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq',
      'invalid_request',
    ],
    [
      '/v1/calibration/pieces?pieceCid=bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
      'invalid_request',
    ],
    ['/v1/calibration/pieces?rootCid=notacid', 'invalid_request'],
    [`/v1/calibration/pieces?rootCid=${rows.piece.cid}`, 'invalid_request'],
    ['/v1/calibration/data-sets?payer=nope', 'invalid_request'],
    ['/v1/calibration/providers?limit=500', 'invalid_request'],
    ['/v1/calibration/providers?payee=nope', 'invalid_request'],
    ['/v1/calibration/providers?address=nope', 'invalid_request'],
    ['/v1/calibration/providers/abc', 'invalid_request'],
    ['/v1/calibration/data-sets/99999999999999999999', 'invalid_request'],
    ['/v1/calibration/rails/99999999999999999999', 'invalid_request'],
    [`/v1/calibration/data-sets?cursor=${btoa('["abc"]')}`, 'invalid_cursor'],
    ['/v1/calibration/rails?state=open', 'invalid_request'],
    ['/v1/calibration/providers?cursor=zzz', 'invalid_cursor'],
  ])('returns 400 for %s', async (path, code) => {
    const { request, fake } = testApp()
    const res = await request(path)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      code
    )
    expect(fake.queries).toHaveLength(0)
  })

  it('returns 404 for unknown networks and routes', async () => {
    const { request } = testApp()
    const network = await request('/v1/filecoin/providers')
    expect(network.status).toBe(404)
    expect(await network.json()).toMatchObject({
      error: { code: 'unknown_network' },
    })
    const route = await request('/nope')
    expect(route.status).toBe(404)
    expect(await route.json()).toMatchObject({ error: { code: 'not_found' } })
  })

  it('reports unknown networks before other validation errors', async () => {
    const { request } = testApp()
    const res = await request('/v1/filecoin/data-sets?payer=nope')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({
      error: { code: 'unknown_network' },
    })
  })

  it.each(['/sitemap.xml', '/filecoin/nope', '/wp-admin/install.php'])(
    'skips network middleware and rate limits for %s',
    async (path) => {
      const { request, fake } = testApp(undefined, {
        RATE_LIMIT_API: fakeLimiter(false),
      })
      const res = await request(path)
      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ error: { code: 'not_found' } })
      expect(fake.closed).toBe(0)
    }
  )

  it('uses the Cloudflare Ray ID as the request id', async () => {
    const { request } = testApp(() => [rows.provider])
    const res = await request('/v1/calibration/providers', {
      headers: { 'cf-ray': 'a44c2706e8c0b23b', 'x-request-id': 'spoofed' },
    })
    expect(res.headers.get('x-request-id')).toBe('a44c2706e8c0b23b')
  })

  it('ignores client request ids without a Ray ID', async () => {
    const { request } = testApp()
    const res = await request('/', { headers: { 'x-request-id': 'spoofed' } })
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('returns 503 for a network without a database binding', async () => {
    const { request, fake } = testApp(undefined, {
      HYPERDRIVE_MAINNET: undefined,
    })
    const res = await request('/v1/mainnet/providers')
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({
      error: { code: 'network_unavailable' },
    })
    expect(fake.queries).toHaveLength(0)
  })

  it('serves mainnet once its binding exists', async () => {
    const { request } = testApp(() => [rows.provider], {
      HYPERDRIVE_MAINNET: { connectionString: 'postgresql://x' } as Hyperdrive,
    })
    expect((await request('/v1/mainnet/providers')).status).toBe(200)
  })

  it('caches serialized /openapi.json per origin across alternating hostnames', async () => {
    const { app, request } = testApp()
    const generate = vi.spyOn(app, 'getOpenAPI31Document')
    const origins = ['https://api.filecoin.io', 'https://api.filecoin.cloud']

    for (const origin of [...origins, ...origins]) {
      const res = await request(`${origin}/openapi.json`)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('cache-control')).toBe('public, max-age=300')
      const doc = (await res.json()) as {
        servers: { url: string }[]
        paths: Record<string, unknown>
      }
      expect(doc.servers[0]?.url).toBe(origin)
      expect(
        Object.keys(doc.paths).filter((path) => path.startsWith('/{network}'))
      ).toEqual([])
    }

    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('bounds the /openapi.json cache by evicting the least-recently-used origin', async () => {
    const { app, request } = testApp()
    const generate = vi.spyOn(app, 'getOpenAPI31Document')

    for (let i = 0; i < 9; i++) {
      const res = await request(`https://origin-${i}.example.com/openapi.json`)
      expect(res.status).toBe(200)
    }
    expect(generate).toHaveBeenCalledTimes(9)

    // origin-8 is still cached; origin-0 was evicted when origin-8 entered.
    expect(
      (await request('https://origin-8.example.com/openapi.json')).status
    ).toBe(200)
    expect(generate).toHaveBeenCalledTimes(9)

    const evicted = await request('https://origin-0.example.com/openapi.json')
    expect(evicted.status).toBe(200)
    expect(
      ((await evicted.json()) as { servers: { url: string }[] }).servers[0]?.url
    ).toBe('https://origin-0.example.com')
    expect(generate).toHaveBeenCalledTimes(10)
  })

  it('hides internal errors', async () => {
    const { request } = testApp(() => {
      throw new Error('relation "secret" does not exist')
    })
    const res = await request('/v1/calibration/providers')
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).not.toContain('secret')
    expect(JSON.parse(text)).toMatchObject({
      error: { code: 'internal_error' },
    })
  })

  it('maps exhausted database connectivity errors to 503 while still logging them', async () => {
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      const { request } = testApp(() => {
        throw Object.assign(
          new Error('write CONNECTION_CLOSED secret.workers.alt:5432'),
          { code: 'CONNECTION_CLOSED' }
        )
      })
      const res = await request('/v1/calibration/providers')
      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).not.toContain('secret.workers.alt')
      expect(JSON.parse(text)).toEqual({
        error: {
          code: 'service_unavailable',
          message: 'Database temporarily unavailable',
        },
      })
      expect(logged).toHaveBeenCalledTimes(1)
      expect(logged.mock.calls[0]?.[0]).toContain('CONNECTION_CLOSED')
    } finally {
      logged.mockRestore()
    }
  })

  it('maps database connect timeouts to 503', async () => {
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      const { request } = testApp(() => {
        throw Object.assign(new Error('CONNECT_TIMEOUT host:5432'), {
          code: 'CONNECT_TIMEOUT',
        })
      })
      const res = await request('/v1/calibration/providers')
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: {
          code: 'service_unavailable',
          message: 'Database temporarily unavailable',
        },
      })
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })

  it('maps Hyperdrive origin connection errors to 503', async () => {
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      const { request } = testApp(() => {
        throw Object.assign(
          new Error('Server connection attempt failed: connection_refused'),
          { code: '58000' }
        )
      })
      const res = await request('/v1/calibration/providers')
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: {
          code: 'service_unavailable',
          message: 'Database temporarily unavailable',
        },
      })
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })
})
