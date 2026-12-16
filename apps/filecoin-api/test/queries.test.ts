import { describe, expect, it } from 'vitest'
import { ApiError } from '../src/errors.ts'
import { NETWORKS } from '../src/networks.ts'
import {
  decodeCursor,
  encodeCursor,
  isInt8,
  toPage,
} from '../src/pagination.ts'
import { listDataSets } from '../src/queries/data-sets.ts'
import { listDataSetPieces, listPieces } from '../src/queries/pieces.ts'
import { getProvider, listProviders } from '../src/queries/providers.ts'
import {
  getRail,
  listRailSettlements,
  listRails,
  railState,
} from '../src/queries/rails.ts'
import {
  listSessionKeyEvents,
  listSessionKeys,
  mapSessionKey,
} from '../src/queries/session-keys.ts'
import { getStatus, parseCheckpoint } from '../src/queries/status.ts'
import { ident, join, raw, render, sql, where } from '../src/sql.ts'
import { fakeDb, rows } from './helpers.ts'

const network = NETWORKS.calibration

describe('sql helpers', () => {
  it('quotes identifiers', () => {
    expect(render(ident('early-repair')).text).toBe('"early-repair"')
    expect(render(ident('a"b')).text).toBe('"a""b"')
  })

  it('numbers placeholders across nested fragments in order', () => {
    const b: string | undefined = undefined
    const query = sql`select 1 ${where([
      sql`a = ${'x'}`,
      b !== undefined && sql`b = ${b}`,
      sql`(c, d) < (${1}, ${2})`,
    ])} limit ${3}`
    expect(render(query)).toEqual({
      text: 'select 1 where a = $1 and (c, d) < ($2, $3) limit $4',
      params: ['x', 1, 2, 3],
    })
  })

  it('renders nothing without conditions and keeps false as a value', () => {
    expect(render(sql`select 1 ${where([undefined, false])}`).text).toBe(
      'select 1 '
    )
    expect(render(sql`a = ${false}`)).toEqual({
      text: 'a = $1',
      params: [false],
    })
    expect(render(where([sql`n > ${1}`], 'having')).text).toBe('having n > $1')
  })

  it('joins fragments', () => {
    expect(render(join([], ', ')).text).toBe('')
    expect(render(join([sql`${1}`, raw('x'), sql`${2}`], ', '))).toEqual({
      text: '$1, x, $2',
      params: [1, 2],
    })
  })

  it('caches rendered SQL per fragment instance', () => {
    const query = sql`select ${1}`
    const first = render(query)
    const second = render(query)
    expect(second).toBe(first)
    expect(render(sql`select ${1}`)).not.toBe(first)
  })
})

describe('pagination', () => {
  it('round-trips cursors', () => {
    const cursor = encodeCursor(['40938', '0'])
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeCursor(cursor, ['int8', 'int8'])).toEqual(['40938', '0'])
  })

  it('rejects malformed cursors', () => {
    expect(() => decodeCursor('zzz', ['int8'])).toThrow(ApiError)
    expect(() => decodeCursor(encodeCursor(['1']), ['int8', 'int8'])).toThrow(
      ApiError
    )
  })

  it('rejects cursor parts that would fail their SQL cast', () => {
    expect(() => decodeCursor(encodeCursor(['abc']), ['int8'])).toThrow(
      ApiError
    )
    expect(() =>
      decodeCursor(encodeCursor(['99999999999999999999']), ['int8'])
    ).toThrow(ApiError)
    expect(() =>
      decodeCursor(encodeCursor(['0xZZ', '1']), ['address', 'int8'])
    ).toThrow(ApiError)
    const address = '0x44f08d1befe61255b3c3a349c392c560fa333759'
    expect(
      decodeCursor(encodeCursor([address, address]), ['address', 'address'])
    ).toEqual([address, address])
  })

  it('bounds ids to the bigint range', () => {
    expect(isInt8('9223372036854775807')).toBe(true)
    expect(isInt8('9223372036854775808')).toBe(false)
    expect(isInt8('-1')).toBe(false)
  })

  it('uses the extra row to emit nextCursor', () => {
    const page = toPage(
      [{ id: 3 }, { id: 2 }, { id: 1 }],
      2,
      (r) => r.id,
      (r) => [r.id]
    )
    expect(page.data).toEqual([3, 2])
    expect(decodeCursor(page.nextCursor ?? '', ['int8'])).toEqual(['2'])
    expect(
      toPage(
        [{ id: 1 }],
        2,
        (r) => r,
        (r) => [r.id]
      ).nextCursor
    ).toBeNull()
  })
})

describe('parseCheckpoint', () => {
  it('decodes timestamp and block number', () => {
    expect(parseCheckpoint(rows.checkpoint.latest_checkpoint)).toEqual({
      timestamp: new Date(1790983380 * 1000).toISOString(),
      blockNumber: '4121900',
    })
    expect(parseCheckpoint(null)).toBeNull()
    expect(parseCheckpoint('123')).toBeNull()
  })
})

describe('providers', () => {
  it('filters case-insensitively by address and payee', async () => {
    const { db, queries } = fakeDb()
    await listProviders(db, network, {
      address: '0xff9fe691b4b01d0d130d2aa2cdd83df013d9eb1f',
      payee: '0x6bde9de4171e493c18ae1ea045bc37726767820c',
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain('from "ozone".providers')
    expect(q?.text).toContain('lower(provider_address) = $1')
    expect(q?.text).toContain('lower(payee) = $2')
    expect(q?.params).toEqual([
      '0xff9fe691b4b01d0d130d2aa2cdd83df013d9eb1f',
      '0x6bde9de4171e493c18ae1ea045bc37726767820c',
      6,
    ])
  })

  it('preserves null payee and lowercases checksummed addresses', async () => {
    const { db } = fakeDb(() => [
      {
        ...rows.provider,
        provider_address: '0x658e67B13F814fa48af1cd0b5695B158E596822E',
        payee: null,
      },
    ])
    const provider = await getProvider(db, network, '2')
    expect(provider.address).toBe('0x658e67b13f814fa48af1cd0b5695b158e596822e')
    expect(provider.payee).toBeNull()
  })
})

describe('payer filters', () => {
  it('filters data sets by payer', async () => {
    const { db, queries } = fakeDb()
    await listDataSets(db, network, {
      payer: '0x480c51fe9fc90e01fa742c51300cc29e151a71cd',
      providerId: '2',
      limit: 10,
    })
    const [q] = queries
    expect(q?.text).toContain('from "ozone".data_sets')
    expect(q?.text).toContain('payer = $1')
    expect(q?.text).toContain('provider_id = $2::bigint')
    expect(q?.params).toEqual([
      '0x480c51fe9fc90e01fa742c51300cc29e151a71cd',
      '2',
      11,
    ])
  })

  it('scans pieces of the payer data sets with a keyset cursor', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      payer: '0x305025d07c1dee47f25a4990179eff2becddca0b',
      cursor: encodeCursor(['40938', '0']),
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain(
      'join "ozone".data_sets d on d.data_set_id = p.data_set_id'
    )
    expect(q?.text).toMatch(
      /p\.data_set_id = any\(array\(select data_set_id\s+from "ozone"\.data_sets where payer = \$1 and data_set_id <= \$2::bigint\)\)/
    )
    expect(q?.text).not.toContain('not deleted')
    expect(q?.text).toContain(
      '(p.data_set_id, p.piece_id) < ($3::bigint, $4::bigint)'
    )
    expect(q?.params).toEqual([
      '0x305025d07c1dee47f25a4990179eff2becddca0b',
      '40938',
      '40938',
      '0',
      6,
    ])
  })

  it('excludes deleted data sets when listing live pieces by payer', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      payer: '0x305025d07c1dee47f25a4990179eff2becddca0b',
      removed: false,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toMatch(
      /where not p\.removed and p\.data_set_id = any\(array\(select data_set_id\s+from "ozone"\.data_sets where payer = \$1 and not deleted\)\)/
    )
    expect(q?.params).toEqual(['0x305025d07c1dee47f25a4990179eff2becddca0b', 6])
  })

  it('keeps deleted data sets when listing removed pieces by payer', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      payer: '0x305025d07c1dee47f25a4990179eff2becddca0b',
      removed: true,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toMatch(
      /where p\.removed and p\.data_set_id = any\(array\(select data_set_id\s+from "ozone"\.data_sets where payer = \$1\)\)/
    )
    expect(q?.text).not.toContain('not deleted')
    expect(q?.params).toEqual(['0x305025d07c1dee47f25a4990179eff2becddca0b', 6])
  })

  it('filters pieces by CID without a data set lookup', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      pieceCid: 'bafk',
      removed: false,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain('where p.cid = $1 and not p.removed')
    expect(q?.text).not.toContain('any(array(')
    expect(q?.params).toEqual(['bafk', 6])
  })

  it('filters pieces by IPFS root CID without a data set lookup', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, { rootCid: 'bafy', limit: 5 })
    const [q] = queries
    expect(q?.text).toContain('where p.ipfs_root_cid = $1')
    expect(q?.text).not.toContain('any(array(')
    expect(q?.text).not.toContain('with_ipfs_indexing')
    expect(q?.params).toEqual(['bafy', 6])
  })

  it('filters payer on the join when an IPFS root CID is supplied', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      payer: '0x305025d07c1dee47f25a4990179eff2becddca0b',
      rootCid: 'bafy',
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain('where p.ipfs_root_cid = $1 and d.payer = $2')
    expect(q?.text).not.toContain('any(array(')
    expect(q?.params).toEqual([
      'bafy',
      '0x305025d07c1dee47f25a4990179eff2becddca0b',
      6,
    ])
  })

  it('filters provider on the join when a piece CID is supplied', async () => {
    const { db, queries } = fakeDb()
    await listPieces(db, network, {
      pieceCid: 'bafk',
      providerId: '1',
      removed: false,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain(
      'where p.cid = $1 and not p.removed and d.provider_id = $2::bigint'
    )
    expect(q?.text).not.toContain('any(array(')
    expect(q?.params).toEqual(['bafk', '1', 6])
  })
})

describe('data set pieces', () => {
  it('emits literal not p.removed when removed is false', async () => {
    const { db, queries } = fakeDb()
    await listDataSetPieces(db, network, {
      dataSetId: '77',
      removed: false,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain(
      'where p.data_set_id = $1::bigint and not p.removed'
    )
    expect(q?.params).toEqual(['77', 6])
  })

  it('emits literal p.removed when removed is true', async () => {
    const { db, queries } = fakeDb()
    await listDataSetPieces(db, network, {
      dataSetId: '77',
      removed: true,
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain('where p.data_set_id = $1::bigint and p.removed')
    expect(q?.text).not.toContain('not p.removed')
    expect(q?.params).toEqual(['77', 6])
  })

  it('omits the removed filter when removed is undefined', async () => {
    const { db, queries } = fakeDb()
    await listDataSetPieces(db, network, {
      dataSetId: '77',
      limit: 5,
    })
    const [q] = queries
    expect(q?.text).toContain('where p.data_set_id = $1::bigint')
    expect(q?.text).not.toContain('p.removed =')
    expect(q?.text).not.toContain('and p.removed')
    expect(q?.text).not.toContain('and not p.removed')
    expect(q?.params).toEqual(['77', 6])
  })
})

describe('rails', () => {
  it('filters by state on the rails table', async () => {
    const { db, queries } = fakeDb()
    await listRails(db, network, { state: 'terminated', limit: 1 })
    expect(queries[0]?.text).toContain('from "ozone".rails')
    expect(queries[0]?.text).toContain(
      'where end_epoch is not null and not finalized'
    )
  })

  it('limits the page before short-circuiting data set rail lookups', async () => {
    const { db, queries } = fakeDb()
    await listRails(db, network, { payer: '0xabc', limit: 2 })
    const text = queries[0]?.text ?? ''
    const pdp = text.indexOf(
      '(select data_set_id from "ozone".data_sets where pdp_rail_id = r.rail_id limit 1)'
    )
    const cacheMiss = text.indexOf(
      '(select data_set_id from "ozone".data_sets where cache_miss_rail_id = r.rail_id limit 1)'
    )
    const cdn = text.indexOf(
      '(select data_set_id from "ozone".data_sets where cdn_rail_id = r.rail_id limit 1)'
    )
    const limit = text.indexOf('order by rail_id desc limit $2')
    expect(text).toContain('coalesce(')
    expect(text).not.toContain('left join lateral')
    expect(pdp).toBeGreaterThan(-1)
    expect(cacheMiss).toBeGreaterThan(pdp)
    expect(cdn).toBeGreaterThan(cacheMiss)
    expect(limit).toBeGreaterThan(cdn)
    expect(text).toContain('where payer = $1')
  })

  it('computes the creation time from the block', async () => {
    const { db } = fakeDb(() => [rows.rail])
    const rail = await getRail(db, network, '12818')
    expect(rail.createdAt).toBe(
      new Date((1667326380 + 3435668 * 30) * 1000).toISOString()
    )
    expect(rail.dataSetId).toBe('14015')
    expect(rail.settledUpTo).toBe('4121831')
  })

  it('pages settlements by block and log index', async () => {
    const { db, queries } = fakeDb(() => [
      { ...rows.settlement, log_index: 12 },
      { ...rows.settlement, log_index: 3 },
    ])
    const page = await listRailSettlements(db, network, {
      railId: '12818',
      limit: 1,
    })
    expect(decodeCursor(page.nextCursor ?? '', ['int8', 'int8'])).toEqual([
      '4121949',
      '12',
    ])
    await listRailSettlements(db, network, {
      railId: '12818',
      limit: 1,
      cursor: page.nextCursor ?? '',
    })
    expect(queries[1]?.text).toContain('from "ozone".rail_settlements s')
    expect(queries[1]?.text).toContain(
      'join "ozone".rails r on r.rail_id = s.rail_id'
    )
    expect(queries[1]?.text).toContain(
      '(s.block_number, s.log_index) < ($2::bigint, $3::int)'
    )
    expect(queries[1]?.params).toEqual(['12818', '4121949', '12', 2])
  })

  it('throws 404 for a missing rail and lowercases addresses', async () => {
    await expect(getRail(fakeDb().db, network, '9')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    })
    const { db } = fakeDb(() => [
      { ...rows.rail, payer: '0x290C51F674ECF478E7EC20810B600BB6526622B4' },
    ])
    const rail = await getRail(db, network, '1')
    expect(rail.payer).toBe('0x290c51f674ecf478e7ec20810b600bb6526622b4')
  })

  it('derives the rail state', () => {
    expect(railState({ end_epoch: null, finalized: false })).toBe('active')
    expect(railState({ end_epoch: '5', finalized: false })).toBe('terminated')
    expect(railState({ end_epoch: '5', finalized: true })).toBe('finalized')
  })
})

describe('session keys', () => {
  it('names known permissions and evaluates expiry', () => {
    const key = mapSessionKey(rows.sessionKey, 1_700_000_000)
    expect(key.active).toBe(true)
    expect(key.permissions.map((p) => [p.name, p.active, p.origin])).toEqual([
      ['addPieces', true, 'synapse'],
      [null, false, null],
    ])
    expect(mapSessionKey(rows.sessionKey, 1_800_000_000).active).toBe(false)
  })

  it('returns null only for a revoked expiry and caps an oversized one', () => {
    const expiry = (value: string) =>
      mapSessionKey(
        {
          ...rows.sessionKey,
          expiry: value,
          permissions: [{ ...rows.sessionKey.permissions[0], expiry: value }],
        },
        0
      )
    expect(expiry('0').expiresAt).toBeNull()
    const max = expiry((2n ** 256n - 1n).toString())
    expect(max.expiresAt).toBe('+275760-09-13T00:00:00.000Z')
    expect(max.permissions[0]?.expiresAt).toBe('+275760-09-13T00:00:00.000Z')
    expect(max.active).toBe(true)
  })

  it('names synapse-core permissions including renamed typehashes', () => {
    const names = (permission: string) =>
      mapSessionKey(
        {
          ...rows.sessionKey,
          permissions: [{ ...rows.sessionKey.permissions[0], permission }],
        },
        0
      ).permissions[0]?.name
    expect(
      names(
        '0x522bd88a11de1cdc6574394dde7a21ae488ff13e16e7408d0ea721dd8479dffc'
      )
    ).toBe('terminateService')
    expect(
      names(
        '0xb0988e9a1e5723860e0f59e0469113fb8a0ce9e83f8a1dd9109527eaad225b37'
      )
    ).toBe('deleteDataSet')
  })

  it('applies the active filter in HAVING', async () => {
    const { db, queries } = fakeDb()
    await listSessionKeys(db, network, {
      rootAddress: '0x44f08d1befe61255b3c3a349c392c560fa333759',
      active: true,
      now: 100,
      limit: 2,
    })
    const [q] = queries
    expect(q?.text).toContain('from "ozone".session_key_permissions')
    expect(q?.text).toContain('where identity = $1')
    expect(q?.text).toContain('having (max(expiry) > $2::numeric) = $3')
    expect(q?.params).toEqual([
      '0x44f08d1befe61255b3c3a349c392c560fa333759',
      100,
      true,
      3,
    ])
  })
})

describe('status', () => {
  it('reads the indexer checkpoint', async () => {
    const { db, queries } = fakeDb(() => [rows.checkpoint])
    const status = await getStatus(db, NETWORKS.calibration)
    expect(queries[0]?.text).toContain('from "ozone"._ponder_checkpoint')
    expect(status.indexers[0]).toMatchObject({
      schema: 'ozone',
      chainId: 314159,
      latest: { blockNumber: '4121900' },
      finalized: null,
    })
  })
})

describe('session key events', () => {
  it('pages events by block and log index', async () => {
    const { db, queries } = fakeDb(() => [
      { ...rows.sessionKeyEvent, log_index: 7 },
      { ...rows.sessionKeyEvent, log_index: 2 },
    ])
    const page = await listSessionKeyEvents(db, network, { limit: 1 })
    expect(decodeCursor(page.nextCursor ?? '', ['int8', 'int8'])).toEqual([
      '3187939',
      '7',
    ])
    expect(queries[0]?.text).toContain('from "ozone".session_key_events')
    expect(queries[0]?.text).toContain(
      'order by block_number desc, log_index desc'
    )
    expect(page.data[0]).toMatchObject({
      permissions: [
        '0x25ebf20299107c91b4624d5bac3a16d32cabf0db23b450ee09ab7732983b1dc9',
      ],
      timestamp: new Date((1667326380 + 3187939 * 30) * 1000).toISOString(),
    })
  })
})
