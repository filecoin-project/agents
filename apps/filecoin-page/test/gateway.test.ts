import { describe, expect, it } from 'vitest'
import { RetrievalError } from '../src/ipfs/errors.ts'
import { Gateway, type OpenFile, type Stat } from '../src/ipfs/gateway.ts'
import { type ByteStore, Network } from '../src/ipfs/network.ts'
import { parseRange } from '../src/shared/range.ts'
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
    expect(await code(gateway.stat(dag.root, ['photo.png']))).toBe(
      'unavailable'
    )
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
  it('reads the three forms and ignores the rest', () => {
    expect(parseRange('bytes=0-99')).toStrictEqual({ first: 0, last: 99 })
    expect(parseRange('bytes=5-')).toStrictEqual({ first: 5, last: undefined })
    expect(parseRange('bytes=-20')).toStrictEqual({ suffix: 20 })
    expect(parseRange('bytes=0-1,5-6')).toBe(undefined)
    expect(parseRange('bytes=9-2')).toBe(undefined)
    expect(parseRange(null)).toBe(undefined)
  })
})
