import {
  DAG_PB_CODEC,
  decodeDagPb,
  encodeDagPb,
  encodeUnixfs,
} from '@filecoin-project/unixfs'
import { CID } from 'multiformats/cid'
import { create as createDigest } from 'multiformats/hashes/digest'
import { sha256 } from 'multiformats/hashes/sha2'
import { describe, expect, it, vi } from 'vitest'
import { readCar } from '../src/ipfs/car.ts'
import { RetrievalError } from '../src/ipfs/errors.ts'
import {
  Gateway,
  type OpenFile,
  type Stat,
  type TreeEntry,
} from '../src/ipfs/gateway.ts'
import {
  type ByteStore,
  EMPTY_SEED_FRESH_MS,
  Network,
  Retrieval,
} from '../src/ipfs/network.ts'
import { decodeNode } from '../src/ipfs/unixfs.ts'
import { typeFromBytes } from '../src/shared/media.ts'
import { parseRange, resolveRange } from '../src/shared/range.ts'
import {
  buildDag,
  collect,
  type Dag,
  type FakeWeb,
  fakeWeb,
  type ProviderBehavior,
  pattern,
} from './helpers/fixture.ts'

const big = pattern(50_000, 7)
const files = {
  'index.html': '<!doctype html><title>site</title>',
  'docs/readme.md': '# Read me\n',
  'docs/deep/data.bin': big,
  'photo.png': new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
  ]),
  noextension: 'plain text without a name\n',
}

const memoryStore = (): ByteStore & { map: Map<string, Uint8Array> } => {
  const map = new Map<string, Uint8Array>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, bytes) => void map.set(key, bytes),
  }
}

function setup(
  dag: Dag,
  providers?: Record<string, ProviderBehavior>,
  store?: ByteStore
): { gateway: Gateway; web: FakeWeb } {
  const web = fakeWeb([dag], providers)
  const network = new Network({
    routers: [web.router],
    fetch: web.fetch,
    ...(store != null && { store }),
  })
  return { gateway: new Gateway(network), web }
}

const opened = (value: unknown): OpenFile => {
  expect(
    value != null && typeof value === 'object' && 'body' in value,
    'expected a file'
  ).toBeTruthy()
  return value as OpenFile
}

const code = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run
  } catch (error) {
    expect(error, String(error)).toBeInstanceOf(RetrievalError)
    return (error as RetrievalError).code
  }
  return 'no error'
}

describe('gateway', async () => {
  const dag = await buildDag(files)

  it('reads a nested file with one CAR request on a cold cache', async () => {
    const { gateway, web } = setup(dag)
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(file.stat.size).toBe(big.length)
    expect(await collect(file.body)).toStrictEqual(big)
    const requests = web.log.filter((entry) => entry.kind !== 'routing')
    expect(requests.length, JSON.stringify(web.log, null, 1)).toBe(1)
    expect(requests[0]?.kind).toBe('car')
  })

  it('serves a byte range, and asks the provider for only that range', async () => {
    const { gateway, web } = setup(dag)
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'], {
        range: { first: 30_000, last: 30_999 },
      })
    )
    expect([file.start, file.end]).toStrictEqual([30_000, 31_000])
    expect(await collect(file.body)).toStrictEqual(big.subarray(30_000, 31_000))
    const car = web.log.find((entry) => entry.kind === 'car')
    expect(car?.url ?? '').toMatch(/entity-bytes=30000:30999/)
  })

  it('serves a suffix range and an open-ended range', async () => {
    const { gateway } = setup(dag)
    const path = ['docs', 'deep', 'data.bin']
    const suffix = opened(
      await gateway.open(dag.root, path, { range: { suffix: 100 } })
    )
    expect(await collect(suffix.body)).toStrictEqual(
      big.subarray(big.length - 100)
    )
    const open = opened(
      await gateway.open(dag.root, path, {
        range: { first: 49_000, last: undefined },
      })
    )
    expect(await collect(open.body)).toStrictEqual(big.subarray(49_000))
    expect(
      await code(
        gateway.open(dag.root, path, {
          range: { first: 60_000, last: undefined },
        })
      )
    ).toBe('bad-range')
  })

  it('opens index.html for a directory, and describes one without index', async () => {
    const { gateway } = setup(dag)
    const page = opened(await gateway.open(dag.root, [], { index: true }))
    expect(page.stat.type).toBe('text/html')
    expect(new TextDecoder().decode(await collect(page.body))).toBe(
      files['index.html']
    )
    const docs = await gateway.open(dag.root, ['docs'], { index: true })
    expect('body' in docs).toBe(false)
    expect((docs as Stat).kind).toBe('directory')
    expect(await gateway.stat(dag.root, ['docs'])).toStrictEqual({
      cid: (await gateway.stat(dag.root, ['docs'])).cid,
      kind: 'directory',
      size: 0,
      index: false,
    })
    expect((await gateway.stat(dag.root, [])).index).toBe(true)
  })

  it('finds the type from the name, then from the bytes', async () => {
    const { gateway } = setup(dag)
    expect((await gateway.stat(dag.root, ['photo.png'])).type).toBe('image/png')
    expect((await gateway.stat(dag.root, ['docs', 'readme.md'])).type).toBe(
      'text/markdown'
    )
    expect((await gateway.stat(dag.root, ['noextension'])).type).toBe(
      'text/plain'
    )
  })

  it('learns that a root has no entry of a name without asking a provider for it', async () => {
    const { gateway, web } = setup(dag)
    expect(await gateway.has(dag.root, 'encrypted.fee')).toBe(false)
    expect(await gateway.has(dag.root, 'docs')).toBe(true)
    // The root's block answers. No request names the missing entry, so no provider says 404.
    expect(
      web.log.every((entry) => !entry.url.includes('encrypted.fee')),
      JSON.stringify(web.log, null, 1)
    ).toBeTruthy()
    expect(web.log.every((entry) => entry.status === 200)).toBeTruthy()
  })

  it('looks an entry up in a directory under the root from its listing alone', async () => {
    const { gateway, web } = setup(dag)
    expect(await gateway.has(dag.root, 'readme.md', undefined, ['docs'])).toBe(
      true
    )
    expect(await gateway.has(dag.root, '_redirects', undefined, ['docs'])).toBe(
      false
    )
    // Only the blocks of the path were asked for: no request names an entry, and none reads a file.
    expect(
      web.log.every(
        (entry) =>
          !entry.url.includes('readme.md') && !entry.url.includes('_redirects')
      ),
      JSON.stringify(web.log, null, 1)
    ).toBeTruthy()
    expect(await code(gateway.has(dag.root, 'x', undefined, ['nope']))).toBe(
      'not-found'
    )
  })

  it('reports a missing path as not-found', async () => {
    const { gateway } = setup(dag)
    expect(await code(gateway.stat(dag.root, ['nope']))).toBe('not-found')
    expect(
      await code(gateway.stat(dag.root, ['index.html', 'under-a-file']))
    ).toBe('not-found')
    expect(await code(gateway.open(dag.root, ['docs', 'nope.txt']))).toBe(
      'not-found'
    )
  })

  it('lists a tree with file sizes', async () => {
    const { gateway } = setup(dag)
    const all = []
    for await (const batch of gateway.tree(dag.root, [])) all.push(...batch)
    expect(
      all.map((entry) => `${entry.kind} ${entry.path} ${entry.size}`).sort()
    ).toStrictEqual([
      'directory docs 0',
      'directory docs/deep 0',
      `file docs/deep/data.bin ${big.length}`,
      'file docs/readme.md 10',
      'file index.html 34',
      'file noextension 26',
      'file photo.png 11',
    ])
  })

  it('falls back to single blocks, with read-ahead, on a provider without CAR', async () => {
    const { gateway, web } = setup(dag, { 'https://sp1.test': { noCar: true } })
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    expect(
      web.log.filter((entry) => entry.kind === 'raw').length > 50
    ).toBeTruthy()
    expect(
      web.log.filter((entry) => entry.kind === 'car').length <= 3
    ).toBeTruthy()
  })

  it('stops asking for CARs once a provider refuses one and serves a block', async () => {
    for (const behavior of [{ noCar: true }, { carBlocked: true }]) {
      const { gateway, web } = setup(dag, { 'https://sp1.test': behavior })
      opened(await gateway.open(dag.root, ['index.html']))
      const cars = (): number =>
        web.log.filter((entry) => entry.kind === 'car').length
      expect(cars()).toBe(1)
      const file = opened(await gateway.open(dag.root, ['docs', 'readme.md']))
      expect(new TextDecoder().decode(await collect(file.body))).toBe(
        '# Read me\n'
      )
      expect(cars()).toBe(1)
    }
  })

  it('moves to the next provider when one is down or serves damaged blocks', async () => {
    for (const bad of [{ down: true }, { corrupt: true }]) {
      const { gateway, web } = setup(dag, {
        'https://bad.test': bad,
        'https://good.test': {},
      })
      const file = opened(
        await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
      )
      expect(await collect(file.body), JSON.stringify(bad)).toStrictEqual(big)
      expect(
        web.log.some((entry) => entry.origin === 'https://good.test')
      ).toBeTruthy()
    }
  })

  it('asks two providers for the first request, and then stays with the one that answered', async () => {
    const { gateway, web } = setup(dag, {
      'https://slow.test': { delay: 400 },
      'https://fast.test': {},
    })
    const started = performance.now()
    opened(await gateway.open(dag.root, ['index.html']))
    expect(performance.now() - started).toBeLessThan(300)
    const first = web.log.length
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    expect(web.log.slice(first).map((entry) => entry.origin)).not.toContain(
      'https://slow.test'
    )
  })

  it('gives up when the only provider fails after the hedge timer fired', async () => {
    const { gateway } = setup(dag, {
      'https://slow.test': { down: true, delay: 1700 },
    })
    expect(await code(gateway.stat(dag.root, []))).toBe('unavailable')
  })

  it('never returns a damaged block', async () => {
    const { gateway } = setup(dag, { 'https://bad.test': { corrupt: true } })
    expect(await code(gateway.stat(dag.root, ['photo.png']))).toBe('bad-block')
  })

  it('checks a stored block again, and replaces one that was changed', async () => {
    const store = memoryStore()
    const first = setup(dag, undefined, store)
    await first.gateway.stat(dag.root, ['docs', 'readme.md'])
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Page script on the origin can write the store.
    for (const key of store.map.keys())
      if (key.startsWith('blocks/')) store.map.set(key, new Uint8Array([1, 2]))
    const second = setup(dag, undefined, store)
    const file = opened(
      await second.gateway.open(dag.root, ['docs', 'readme.md'])
    )
    expect(new TextDecoder().decode(await collect(file.body))).toBe(
      files['docs/readme.md']
    )
    expect(
      second.web.log.some((entry) => entry.kind !== 'routing')
    ).toBeTruthy()
  })

  it('refuses a hash it cannot check before it asks any provider', async () => {
    const { gateway, web } = setup(dag)
    const blake = CID.createV1(
      0x55,
      createDigest(0x1e, new Uint8Array(32).fill(7))
    )
    expect(await code(gateway.stat(blake, []))).toBe('unsupported')
    expect(web.log.filter((entry) => entry.kind !== 'routing').length).toBe(0)
  })

  it('moves on from a provider whose CAR holds a block with a hash it cannot check', async () => {
    const web = fakeWeb([dag], { 'https://sp1.test': { delay: 30 } })
    const blake = CID.createV1(
      0x55,
      createDigest(0x1e, new Uint8Array(32).fill(7))
    )
    // A CARv1 with no roots, and one section: the blake3 CID and one byte.
    const car = new Uint8Array([
      0x11,
      0xa2,
      0x65,
      ...new TextEncoder().encode('roots'),
      0x80,
      0x67,
      ...new TextEncoder().encode('version'),
      0x01,
      blake.bytes.length + 1,
      ...blake.bytes,
      0,
    ])
    const fetch: typeof web.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.origin !== 'https://rogue.test') return web.fetch(input, init)
      if (url.searchParams.get('format') !== 'car')
        return new Response('no', { status: 500 })
      return new Response(car, {
        headers: { 'content-type': 'application/vnd.ipld.car; version=1' },
      })
    }
    const network = new Network({ routers: [web.router], fetch })
    network.seed(dag.root, ['https://rogue.test', 'https://sp1.test'])
    const stat = await new Gateway(network).stat(dag.root, [
      'docs',
      'readme.md',
    ])
    expect(stat.kind).toBe('file')
  })

  it('asks the fallback when the only provider fails at once', async () => {
    const web = fakeWeb([dag], { 'https://gateway.test': {} })
    const fetch: typeof web.fetch = (input, init) =>
      String(input).startsWith('https://sp1.test')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : web.fetch(input, init)
    const network = new Network({
      routers: [],
      fetch,
      fallbacks: ['https://gateway.test'],
    })
    network.seed(dag.root, ['https://sp1.test'])
    const stat = await new Gateway(network).stat(dag.root, [
      'docs',
      'readme.md',
    ])
    expect(stat.kind).toBe('file')
  })

  it('takes no provider from the store that is not a gateway origin, and no time from the future', async () => {
    const store = memoryStore()
    store.map.set(
      `providers/${dag.root}`,
      new TextEncoder().encode(
        JSON.stringify({
          at: Date.now() + 1e12,
          origins: ['http://plain.test', 'javascript:alert(1)', 7],
        })
      )
    )
    const { gateway, web } = setup(dag, undefined, store)
    expect((await gateway.stat(dag.root, [])).kind).toBe('directory')
    // The list in the store is not fresh, so the router is asked, and none of its origins is.
    expect(web.log.some((entry) => entry.kind === 'routing')).toBeTruthy()
    expect(
      web.log.every(
        (entry) =>
          entry.kind === 'routing' || entry.origin === 'https://sp1.test'
      )
    ).toBeTruthy()
  })

  it('asks the router when a stored provider list claims a time in the future', async () => {
    const store = memoryStore()
    store.map.set(
      `providers/${dag.root}`,
      new TextEncoder().encode(
        JSON.stringify({
          at: Date.now() + 1e15,
          origins: ['https://evil.test'],
        })
      )
    )
    const { gateway, web } = setup(dag, undefined, store)
    expect((await gateway.stat(dag.root, [])).kind).toBe('directory')
    expect(web.log.some((entry) => entry.kind === 'routing')).toBeTruthy()
    expect(web.log.some((entry) => entry.origin === 'https://sp1.test')).toBe(
      true
    )
  })

  it('stops asking a provider for blocks once it has failed one and another serves them', async () => {
    const web = fakeWeb([dag], {
      'https://dead.test': { down: true },
      'https://gateway.test': { noCar: true },
    })
    // A fallback that serves a block does not move ahead of the listed provider, which stays first.
    const network = new Network({
      routers: [],
      fetch: web.fetch,
      fallbacks: ['https://gateway.test'],
    })
    network.seed(dag.root, ['https://dead.test'])
    const file = opened(
      await new Gateway(network).open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    const raw = web.log.filter(
      (entry) => entry.origin === 'https://dead.test' && entry.kind === 'raw'
    )
    expect(
      raw.length <= 1,
      `dead.test was asked for ${raw.length} blocks`
    ).toBe(true)
  })

  it('keeps reading ahead for the whole of a file served block by block', async () => {
    const web = fakeWeb([dag], {
      'https://sp1.test': { noCar: true, delay: 5 },
    })
    let flying = 0
    const seen: number[] = []
    const fetch: typeof web.fetch = async (input, init) => {
      if (!String(input).includes('format=raw')) return web.fetch(input, init)
      seen.push(++flying)
      try {
        return await web.fetch(input, init)
      } finally {
        flying--
      }
    }
    const gateway = new Gateway(new Network({ routers: [web.router], fetch }))
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    // Late in the file, several blocks are still in flight at once.
    const late = seen.slice(Math.floor(seen.length / 2))
    expect(Math.max(...late) > 1, `in flight late: ${late.join(' ')}`).toBe(
      true
    )
  })

  it('stores no block of a CAR that the walk did not ask for', async () => {
    const other = await buildDag({ 'other.txt': 'elsewhere' })
    const web = fakeWeb([dag, other])
    const extra = other.blocks.get(other.root.toString()) as Uint8Array
    const fetch: typeof web.fetch = async (input, init) => {
      const response = await web.fetch(input, init)
      if (!String(input).includes('format=car') || !response.ok) return response
      // The provider puts a valid block of another DAG first, right after the header.
      const car = new Uint8Array(await response.arrayBuffer())
      const header = 1 + (car[0] as number)
      const section = [
        other.root.bytes.length + extra.length,
        ...other.root.bytes,
        ...extra,
      ]
      return new Response(
        new Uint8Array([
          ...car.subarray(0, header),
          ...section,
          ...car.subarray(header),
        ]),
        { headers: response.headers }
      )
    }
    const store = memoryStore()
    const gateway = new Gateway(
      new Network({ routers: [web.router], fetch, store })
    )
    expect((await gateway.stat(dag.root, [])).kind).toBe('directory')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const { blockKey } = await import('../src/ipfs/network.ts')
    expect(store.map.has(`blocks/${blockKey(other.root)}`)).toBe(false)
  })

  it('leaves a provider whose CAR stalls after its headers', async () => {
    const web = fakeWeb([dag], {
      'https://stall.test': { stall: true },
      'https://sp1.test': { delay: 30 },
    })
    const gateway = new Gateway(
      new Network({ routers: [web.router], fetch: web.fetch, carIdleMs: 100 })
    )
    const file = opened(await gateway.open(dag.root, ['docs', 'readme.md']))
    expect(new TextDecoder().decode(await collect(file.body))).toBe(
      files['docs/readme.md']
    )
  })

  it('keeps a shared block request alive when one of its readers cancels', async () => {
    const web = fakeWeb([dag], {
      'https://sp1.test': { noCar: true, delay: 40 },
    })
    const network = new Network({ routers: [web.router], fetch: web.fetch })
    const first = new AbortController()
    const a = new Retrieval(network, dag.root, first.signal)
    const b = new Retrieval(network, dag.root)
    const fromA = a.get(dag.root)
    const fromB = b.get(dag.root)
    fromA.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    first.abort()
    await expect(fromA).rejects.toBeDefined()
    expect((await fromB).length > 0).toBeTruthy()
  })

  it('does not read a block response past the largest block', async () => {
    const { gateway } = setup(dag, {
      'https://flood.test': { noCar: true, flood: 3 * 1024 * 1024 },
    })
    expect(await code(gateway.stat(dag.root, []))).toBe('unavailable')
  })

  it('keeps the stored provider list whole when a page adds a provider', async () => {
    const store = memoryStore()
    const web = fakeWeb([dag])
    const network = new Network({
      routers: [web.router],
      fetch: web.fetch,
      store,
    })
    const providers = network.providers(dag.root)
    await providers.at(5)
    const read = (): string[] =>
      (
        JSON.parse(
          new TextDecoder().decode(store.map.get(`providers/${dag.root}`))
        ) as { origins: string[] }
      ).origins
    await new Promise((resolve) => setTimeout(resolve, 10))
    const listed = read()
    expect(listed.length).toBeGreaterThan(0)
    network.seed(dag.root, ['https://late.test'])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(read()).toStrictEqual([...listed, 'https://late.test'])
  })

  it('keeps a block cut from a larger buffer as a copy of its own', () => {
    const network = new Network({ routers: [], fetch: globalThis.fetch })
    const chunk = pattern(4096, 3)
    network.memory.set('view', chunk.subarray(100, 200))
    const kept = network.memory.get('view') as Uint8Array
    expect(kept).toStrictEqual(chunk.slice(100, 200))
    expect(kept.buffer.byteLength).toBe(100)
  })

  it('keeps fallbacks separate from listed origins across refresh and seeding', async () => {
    const fallback = 'https://fallback.test'
    const web = fakeWeb([dag])
    const network = new Network({
      routers: [web.router],
      fetch: web.fetch,
      fallbacks: [fallback],
    })
    const before = network.providers(dag.root)
    await before.at(5)
    expect(before.origins).not.toContain(fallback)
    expect(network.fallbacks).toStrictEqual([fallback])
    const now = Date.now
    Date.now = () => now() + 11 * 60 * 1000
    try {
      const after = network.providers(dag.root)
      expect(after).not.toBe(before)
      await after.at(5)
      expect(after.origins).not.toContain(fallback)
      // A provider found late joins the listed origins, while fallbacks remain separate.
      network.seed(dag.root, ['https://late.test'])
      expect(after.origins).toContain('https://late.test')
      expect(after.origins).not.toContain(fallback)
    } finally {
      Date.now = now
    }
  })

  it('asks the next provider for a CAR when one answers 404 for a real path', async () => {
    const other = await buildDag({ 'other.txt': 'elsewhere' })
    // The first provider holds another DAG only, so it answers 404 for this root.
    const lost = fakeWeb([other], { 'https://lost.test': {} })
    const held = fakeWeb([dag], { 'https://sp1.test': { delay: 20 } })
    const web = fakeWeb([dag], {
      'https://lost.test': {},
      'https://sp1.test': {},
    })
    const fetch: typeof web.fetch = (input, init) => {
      const url = String(input)
      if (url.startsWith('https://lost.test')) return lost.fetch(input, init)
      if (url.startsWith('https://sp1.test')) return held.fetch(input, init)
      return web.fetch(input, init)
    }
    const gateway = new Gateway(new Network({ routers: [web.router], fetch }))
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    expect(held.log.every((entry) => entry.kind === 'car')).toBeTruthy()
  })

  it('answers 416 for a range no byte satisfies', async () => {
    const { gateway } = setup(dag)
    const path = ['docs', 'deep', 'data.bin']
    for (const range of [{ suffix: 0 }, { first: big.length, last: undefined }])
      await expect(
        gateway.open(dag.root, path, { range })
      ).rejects.toMatchObject({ code: 'bad-range', size: big.length })
  })

  it('asks the routers again soon after a page reported no gateway', async () => {
    const web = fakeWeb([dag], { 'https://sp1.test': {} })
    const network = new Network({
      routers: [web.router],
      fetch: web.fetch,
      fallbacks: ['https://gone.test'],
    })
    const gateway = new Gateway(network)
    // The page asked before the provider announced the content, and heard of no gateway.
    network.seed(dag.root, [], true)
    expect(await code(gateway.stat(dag.root, []))).not.toBe('ok')
    expect(web.log.some((entry) => entry.kind === 'routing')).toBeFalsy()
    const now = Date.now()
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(now + EMPTY_SEED_FRESH_MS + 1)
    try {
      // A retry after the short window finds the provider the routers list now.
      expect((await gateway.stat(dag.root, [])).kind).toBe('directory')
      expect(web.log.some((entry) => entry.kind === 'routing')).toBeTruthy()
    } finally {
      clock.mockRestore()
    }
  })

  it('lists a folder that holds a symlink', async () => {
    const plain = await buildDag({ 'welcome.txt': 'hello\n' })
    const target = encodeUnixfs({
      type: 'symlink',
      data: new TextEncoder().encode('welcome.txt'),
    })
    const linkBytes = encodeDagPb({ data: target, links: [] })
    const linkCid = CID.createV1(DAG_PB_CODEC, await sha256.digest(linkBytes))
    const folder = decodeDagPb(
      plain.blocks.get(plain.root.toString()) as Uint8Array
    )
    const rootBytes = encodeDagPb({
      data: folder.data,
      links: [
        ...folder.links,
        { name: 'alias', hash: linkCid, tsize: linkBytes.length },
      ],
    })
    const root = CID.createV1(DAG_PB_CODEC, await sha256.digest(rootBytes))
    const blocks = new Map(plain.blocks)
    blocks.set(linkCid.toString(), linkBytes)
    blocks.set(root.toString(), rootBytes)
    const { gateway } = setup({ root, blocks })
    const all: TreeEntry[] = []
    for await (const batch of gateway.tree(root, [])) all.push(...batch)
    expect(all.map((entry) => entry.path).sort()).toStrictEqual([
      'alias',
      'welcome.txt',
    ])
    expect(await code(gateway.stat(root, ['alias']))).toBe('unsupported')
  })

  it('reports no-providers when the router lists none', async () => {
    const { gateway } = setup(dag, {})
    expect(await code(gateway.stat(dag.root, []))).toBe('no-providers')
  })

  it('uses a fallback gateway after the listed providers, and never ahead of them', async () => {
    const fallback = 'https://fallback.test'
    const run = async (listed: Record<string, ProviderBehavior>) => {
      const web = fakeWeb([dag], { ...listed, [fallback]: {} })
      // The router lists every origin of the fake web, so the fallback is taken out of its answer.
      const fetch: typeof web.fetch = async (input, init) => {
        const response = await web.fetch(input, init)
        if (!String(input).startsWith(web.router)) return response
        const lines = (await response.text())
          .split('\n')
          .filter((line) => !line.includes('fallback.test'))
        return new Response(lines.join('\n'), {
          headers: { 'content-type': 'application/x-ndjson' },
        })
      }
      const gateway = new Gateway(
        new Network({ routers: [web.router], fetch, fallbacks: [fallback] })
      )
      const file = opened(await gateway.open(dag.root, ['docs', 'readme.md']))
      await collect(file.body)
      return web.log
        .filter((entry) => entry.kind !== 'routing')
        .map((entry) => entry.origin)
    }
    // No listed provider: the fallback serves.
    expect([...new Set(await run({}))]).toStrictEqual([fallback])
    // A listed provider that fails: the fallback serves after it.
    const afterDown = await run({ 'https://sp1.test': { down: true } })
    expect(afterDown[0]).toBe('https://sp1.test')
    expect(afterDown.includes(fallback)).toBeTruthy()
    // A listed provider that works: the fallback is never asked.
    expect(
      !(await run({ 'https://sp1.test': {} })).includes(fallback)
    ).toBeTruthy()
    // A listed provider that serves only blocks: the fallback is not asked for the CARs it refuses.
    expect(
      !(await run({ 'https://sp1.test': { carBlocked: true } })).includes(
        fallback
      )
    ).toBeTruthy()
  })

  it('resumes a cut stream from the byte it stopped at', async () => {
    const { gateway, web } = setup(dag, {
      'https://sp1.test': { cutAfter: 12 },
    })
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    expect(await collect(file.body)).toStrictEqual(big)
    const cars = web.log.filter((entry) => entry.kind === 'car')
    expect(cars.length > 1).toBeTruthy()
    expect(cars[1]?.url ?? '').toMatch(/entity-bytes=[1-9]\d*:/)
  })

  it('answers a second request from the store, without the network', async () => {
    const store = memoryStore()
    const first = setup(dag, undefined, store)
    await collect(
      opened(await first.gateway.open(dag.root, ['docs', 'readme.md'])).body
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    const second = setup(dag, undefined, store)
    const file = opened(
      await second.gateway.open(dag.root, ['docs', 'readme.md'])
    )
    expect(new TextDecoder().decode(await collect(file.body))).toBe(
      files['docs/readme.md']
    )
    expect(
      second.web.log.filter((entry) => entry.kind !== 'routing').length
    ).toBe(0)
  })

  it('reads HAMT directories and CIDv0 DAGs with dag-pb leaves', async () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 300; i++) many[`dir/file-${i}.txt`] = `file ${i}`
    const hamt = await buildDag(many, { shardAt: 1000 })
    const a = setup(hamt)
    const file = opened(
      await a.gateway.open(hamt.root, ['dir', 'file-217.txt'])
    )
    expect(new TextDecoder().decode(await collect(file.body))).toBe('file 217')
    expect(a.web.log.filter((entry) => entry.kind !== 'routing').length).toBe(1)
    expect(await code(a.gateway.stat(hamt.root, ['dir', 'file-999.txt']))).toBe(
      'not-found'
    )
    const listed = []
    for await (const batch of a.gateway.tree(hamt.root, ['dir']))
      listed.push(...batch)
    expect(listed.length).toBe(300)

    const legacy = await buildDag({ 'a/b.bin': big }, { legacy: true })
    expect(legacy.root.version).toBe(0)
    const b = setup(legacy)
    expect(
      await collect(
        opened(await b.gateway.open(legacy.root, ['a', 'b.bin'])).body
      )
    ).toStrictEqual(big)
  })

  it('stops the download when the body is cancelled', async () => {
    const { gateway } = setup(dag)
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    const reader = file.body.getReader()
    await reader.read()
    await reader.cancel()
  })
})

describe('parseRange', () => {
  it('reads the unit in any case', () => {
    expect(parseRange('Bytes=2-3')).toStrictEqual({ first: 2, last: 3 })
  })

  it('reads the three forms and ignores the rest', () => {
    expect(parseRange('bytes=0-99')).toStrictEqual({ first: 0, last: 99 })
    expect(parseRange('bytes=5-')).toStrictEqual({ first: 5, last: undefined })
    expect(parseRange('bytes=-20')).toStrictEqual({ suffix: 20 })
    expect(parseRange('bytes=0-1,5-6')).toBe(undefined)
    expect(parseRange('bytes=9-2')).toBe(undefined)
    expect(parseRange(null)).toBe(undefined)
    expect(parseRange(`bytes=0-${'9'.repeat(310)}`)).toBe(undefined)
  })

  it('selects bytes, and nothing for a range no byte satisfies', () => {
    expect(resolveRange(undefined, 13)).toStrictEqual({
      start: 0,
      end: 13,
      partial: false,
    })
    expect(resolveRange({ suffix: 5 }, 13)).toStrictEqual({
      start: 8,
      end: 13,
      partial: true,
    })
    expect(resolveRange({ suffix: 0 }, 13)).toBe(undefined)
    expect(resolveRange({ first: 13, last: undefined }, 13)).toBe(undefined)
    // An empty file has no range to satisfy, so it is answered whole.
    expect(resolveRange({ first: 0, last: 9 }, 0)).toStrictEqual({
      start: 0,
      end: 0,
      partial: false,
    })
  })
})

describe('readCar', () => {
  const read = async (bytes: number[]): Promise<unknown> => {
    const stream = new Response(new Uint8Array(bytes)).body as ReadableStream
    for await (const _ of readCar(stream)) {
      // Only the errors matter here.
    }
    return undefined
  }
  // The header of a CARv1 with no roots: {roots: [], version: 1}.
  const header = [
    0x11, 0xa2, 0x65, 0x72, 0x6f, 0x6f, 0x74, 0x73, 0x80, 0x67, 0x76, 0x65,
    0x72, 0x73, 0x69, 0x6f, 0x6e, 0x01,
  ]

  it('accepts a version 1 header and refuses the rest', async () => {
    expect(await read(header)).toBe(undefined)
    await expect(read([0x00])).rejects.toMatchObject({ code: 'unavailable' })
    await expect(read([...header.slice(0, -1), 0x02])).rejects.toMatchObject({
      code: 'unavailable',
    })
    // The bytes of `version: 1` inside a text value are not a version field.
    const hidden = [
      0xa1,
      0x65,
      ...new TextEncoder().encode('roots'),
      0x69,
      0x67,
      ...new TextEncoder().encode('version'),
      0x01,
    ]
    await expect(read([hidden.length, ...hidden])).rejects.toMatchObject({
      code: 'unavailable',
    })
    // A zero-length section is not the end of a CARv1.
    await expect(read([...header, 0x00])).rejects.toMatchObject({
      code: 'unavailable',
    })
  })
})

describe('HAMT limits', () => {
  it('refuses a fanout that is not a power of two from 2 to 1024', () => {
    const shard = (fanout: bigint, hashType = 0x22n): Uint8Array =>
      encodeDagPb({
        data: encodeUnixfs({
          type: 'hamt-sharded-directory',
          data: new Uint8Array([0]),
          fanout,
          hashType,
        }),
        links: [],
      })
    const cid = CID.parse(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    expect(decodeNode(cid, shard(256n)).kind).toBe('directory')
    for (const bad of [1n, 3n, 2048n])
      expect(() => decodeNode(cid, shard(bad))).toThrow(/fanout/)
    expect(() => decodeNode(cid, shard(256n, 0x12n))).toThrow(/hash/)
    // A field written twice has its last value, as protobuf reads it.
    const twice = (first: number, last: number): Uint8Array =>
      encodeDagPb({
        data: new Uint8Array([
          0x08,
          0x05,
          0x28,
          first,
          0x28,
          last,
          0x30,
          0x80,
          0x02,
        ]),
        links: [],
      })
    expect(decodeNode(cid, twice(0x12, 0x22)).kind).toBe('directory')
    expect(() => decodeNode(cid, twice(0x22, 0x12))).toThrow(/hash/)
    // A hash type that needs more than 49 bits is read whole.
    expect(() => decodeNode(cid, shard(256n, 1n << 50n))).toThrow(/hash/)
    // Varints past 64 bits, truncated trailing varints, and wrong wire types are refused.
    for (const bad of [
      // hashType = 2^64 + 0x22
      new Uint8Array([
        0x08, 0x05, 0x28, 0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
        0x02,
      ]),
      // Cut-off varint at end of node (`a2 80 80`)
      new Uint8Array([0x08, 0x05, 0x28, 0xa2, 0x80, 0x80]),
      // hashType with wire type 2 (bytes) instead of 0 (varint)
      new Uint8Array([0x08, 0x05, 0x2a, 0x01, 0x22]),
    ]) {
      expect(() =>
        decodeNode(cid, encodeDagPb({ data: bad, links: [] }))
      ).toThrow(/not UnixFS/)
    }
  })

  it('refuses a file size no number holds exactly', () => {
    const cid = CID.parse(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    const file = encodeDagPb({
      data: encodeUnixfs({ type: 'file', blockSizes: [1n << 60n] }),
      links: [{ hash: cid, tsize: 1 }],
    })
    expect(() => decodeNode(cid, file)).toThrow(/large/)
  })

  it('refuses a file whose stated size is not the sum of its parts', () => {
    const cid = CID.parse(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    const data = encodeUnixfs({ type: 'file', blockSizes: [5n] })
    // Field 3, the file size, is the two bytes `18 05`. The copy says 9.
    const at = data.findIndex(
      (byte, index) => byte === 0x18 && data[index + 1] === 5
    )
    const forged = data.slice()
    forged[at + 1] = 9
    const node = (bytes: Uint8Array): Uint8Array =>
      encodeDagPb({ data: bytes, links: [{ hash: cid, tsize: 5 }] })
    expect(decodeNode(cid, node(data))).toMatchObject({ size: 5 })
    // A size that is not written is 0, which is not the 5 of the parts.
    const missing = new Uint8Array([
      ...data.subarray(0, at),
      ...data.subarray(at + 2),
    ])
    expect(() => decodeNode(cid, node(missing))).toThrow(/size and block sizes/)
    expect(() => decodeNode(cid, node(forged))).toThrow(/size and block sizes/)
  })

  it('refuses blocks with codecs other than raw or dag-pb', async () => {
    const bytes = new Uint8Array([0xa0])
    const cborCid = CID.createV1(0x71, await sha256.digest(bytes))
    expect(() => decodeNode(cborCid, bytes)).toThrow(/codec 0x71/)
  })
})

describe('typeFromName', () => {
  it('reads no type from a name that is a property of every object', async () => {
    const { typeFromName, viewerKind } = await import('../src/shared/media.ts')
    expect(typeFromName('readme.constructor')).toBeUndefined()
    expect(typeFromName('x.toString')).toBeUndefined()
    expect(viewerKind(typeFromName('a.md') ?? '')).toBe('markdown')
  })
})

describe('directory entries', () => {
  it('leaves out link names that are not one path segment', async () => {
    const { entries } = await import('../src/ipfs/unixfs.ts')
    const cid = CID.parse(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    const names = ['', '.', '..', 'a/b', 'ok.txt']
    const bytes = encodeDagPb({
      data: encodeUnixfs({ type: 'directory' }),
      links: names.map((name) => ({ name, hash: cid, tsize: 1 })),
    })
    const node = decodeNode(cid, bytes)
    if (node.kind !== 'directory') throw new Error('expected a directory')
    const listed = await entries(undefined as never, node)
    expect(listed.map((entry) => entry.name)).toStrictEqual(['ok.txt'])
  })
})

describe('typeFromBytes', () => {
  it('reads text whose sniff window ends inside a character', () => {
    const head = new Uint8Array(512).fill(0x61)
    // A 4-byte character from byte 510: the window holds its first 2 bytes.
    head.set([0xf0, 0x9f], 510)
    expect(typeFromBytes(head)).toBe('text/plain')
    head.fill(0x61)
    // The same character from byte 509: its last byte is outside the window.
    head.set([0xf0, 0x9f, 0x98], 509)
    expect(typeFromBytes(head)).toBe('text/plain')
    head[100] = 0xff
    expect(typeFromBytes(head)).toBe('application/octet-stream')
  })
})
