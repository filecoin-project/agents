import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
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
  assert.ok(
    value != null && typeof value === 'object' && 'body' in value,
    'expected a file'
  )
  return value as OpenFile
}

const code = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run
  } catch (error) {
    assert.ok(error instanceof RetrievalError, String(error))
    return error.code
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
    assert.equal(file.stat.size, big.length)
    assert.deepEqual(await collect(file.body), big)
    const requests = web.log.filter((entry) => entry.kind !== 'routing')
    assert.equal(requests.length, 1, JSON.stringify(web.log, null, 1))
    assert.equal(requests[0]?.kind, 'car')
  })

  it('serves a byte range, and asks the provider for only that range', async () => {
    const { gateway, web } = setup(dag)
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'], {
        range: { first: 30_000, last: 30_999 },
      })
    )
    assert.deepEqual([file.start, file.end], [30_000, 31_000])
    assert.deepEqual(await collect(file.body), big.subarray(30_000, 31_000))
    const car = web.log.find((entry) => entry.kind === 'car')
    assert.match(car?.url ?? '', /entity-bytes=30000:30999/)
  })

  it('serves a suffix range and an open-ended range', async () => {
    const { gateway } = setup(dag)
    const path = ['docs', 'deep', 'data.bin']
    const suffix = opened(
      await gateway.open(dag.root, path, { range: { suffix: 100 } })
    )
    assert.deepEqual(await collect(suffix.body), big.subarray(big.length - 100))
    const open = opened(
      await gateway.open(dag.root, path, {
        range: { first: 49_000, last: undefined },
      })
    )
    assert.deepEqual(await collect(open.body), big.subarray(49_000))
    assert.equal(
      await code(
        gateway.open(dag.root, path, {
          range: { first: 60_000, last: undefined },
        })
      ),
      'bad-range'
    )
  })

  it('opens index.html for a directory, and describes one without index', async () => {
    const { gateway } = setup(dag)
    const page = opened(await gateway.open(dag.root, [], { index: true }))
    assert.equal(page.stat.type, 'text/html')
    assert.equal(
      new TextDecoder().decode(await collect(page.body)),
      files['index.html']
    )
    const docs = await gateway.open(dag.root, ['docs'], { index: true })
    assert.equal('body' in docs, false)
    assert.equal((docs as Stat).kind, 'directory')
    assert.deepEqual(await gateway.stat(dag.root, ['docs']), {
      cid: (await gateway.stat(dag.root, ['docs'])).cid,
      kind: 'directory',
      size: 0,
      index: false,
    })
    assert.equal((await gateway.stat(dag.root, [])).index, true)
  })

  it('finds the type from the name, then from the bytes', async () => {
    const { gateway } = setup(dag)
    assert.equal(
      (await gateway.stat(dag.root, ['photo.png'])).type,
      'image/png'
    )
    assert.equal(
      (await gateway.stat(dag.root, ['docs', 'readme.md'])).type,
      'text/markdown'
    )
    assert.equal(
      (await gateway.stat(dag.root, ['noextension'])).type,
      'text/plain'
    )
  })

  it('reports a missing path as not-found', async () => {
    const { gateway } = setup(dag)
    assert.equal(await code(gateway.stat(dag.root, ['nope'])), 'not-found')
    assert.equal(
      await code(gateway.stat(dag.root, ['index.html', 'under-a-file'])),
      'not-found'
    )
    assert.equal(
      await code(gateway.open(dag.root, ['docs', 'nope.txt'])),
      'not-found'
    )
  })

  it('lists a tree with file sizes', async () => {
    const { gateway } = setup(dag)
    const all = []
    for await (const batch of gateway.tree(dag.root, [])) all.push(...batch)
    assert.deepEqual(
      all.map((entry) => `${entry.kind} ${entry.path} ${entry.size}`).sort(),
      [
        'directory docs 0',
        'directory docs/deep 0',
        `file docs/deep/data.bin ${big.length}`,
        'file docs/readme.md 10',
        'file index.html 34',
        'file noextension 26',
        'file photo.png 11',
      ]
    )
  })

  it('falls back to single blocks, with read-ahead, on a provider without CAR', async () => {
    const { gateway, web } = setup(dag, { 'https://sp1.test': { noCar: true } })
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    assert.deepEqual(await collect(file.body), big)
    assert.ok(web.log.filter((entry) => entry.kind === 'raw').length > 50)
    assert.ok(web.log.filter((entry) => entry.kind === 'car').length <= 3)
  })

  it('stops asking for CARs once a provider refuses one and serves a block', async () => {
    for (const behavior of [{ noCar: true }, { carBlocked: true }]) {
      const { gateway, web } = setup(dag, { 'https://sp1.test': behavior })
      opened(await gateway.open(dag.root, ['index.html']))
      const cars = (): number =>
        web.log.filter((entry) => entry.kind === 'car').length
      assert.equal(cars(), 1)
      const file = opened(await gateway.open(dag.root, ['docs', 'readme.md']))
      assert.equal(
        new TextDecoder().decode(await collect(file.body)),
        '# Read me\n'
      )
      assert.equal(cars(), 1)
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
      assert.deepEqual(await collect(file.body), big, JSON.stringify(bad))
      assert.ok(web.log.some((entry) => entry.origin === 'https://good.test'))
    }
  })

  it('gives up when the only provider fails after the hedge timer fired', async () => {
    const { gateway } = setup(dag, {
      'https://slow.test': { down: true, delay: 1700 },
    })
    assert.equal(await code(gateway.stat(dag.root, [])), 'unavailable')
  })

  it('never returns a damaged block', async () => {
    const { gateway } = setup(dag, { 'https://bad.test': { corrupt: true } })
    assert.equal(
      await code(gateway.stat(dag.root, ['photo.png'])),
      'unavailable'
    )
  })

  it('reports no-providers when the router lists none', async () => {
    const { gateway } = setup(dag, {})
    assert.equal(await code(gateway.stat(dag.root, [])), 'no-providers')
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
    assert.deepEqual([...new Set(await run({}))], [fallback])
    // A listed provider that fails: the fallback serves after it.
    const afterDown = await run({ 'https://sp1.test': { down: true } })
    assert.equal(afterDown[0], 'https://sp1.test')
    assert.ok(afterDown.includes(fallback))
    // A listed provider that works: the fallback is never asked.
    assert.ok(!(await run({ 'https://sp1.test': {} })).includes(fallback))
    // A listed provider that serves only blocks: the fallback is not asked for the CARs it refuses.
    assert.ok(
      !(await run({ 'https://sp1.test': { carBlocked: true } })).includes(
        fallback
      )
    )
  })

  it('resumes a cut stream from the byte it stopped at', async () => {
    const { gateway, web } = setup(dag, {
      'https://sp1.test': { cutAfter: 12 },
    })
    const file = opened(
      await gateway.open(dag.root, ['docs', 'deep', 'data.bin'])
    )
    assert.deepEqual(await collect(file.body), big)
    const cars = web.log.filter((entry) => entry.kind === 'car')
    assert.ok(cars.length > 1)
    assert.match(cars[1]?.url ?? '', /entity-bytes=[1-9]\d*:/)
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
    assert.equal(
      new TextDecoder().decode(await collect(file.body)),
      files['docs/readme.md']
    )
    assert.equal(
      second.web.log.filter((entry) => entry.kind !== 'routing').length,
      0
    )
  })

  it('reads HAMT directories and CIDv0 DAGs with dag-pb leaves', async () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 300; i++) many[`dir/file-${i}.txt`] = `file ${i}`
    const hamt = await buildDag(many, { shardAt: 1000 })
    const a = setup(hamt)
    const file = opened(
      await a.gateway.open(hamt.root, ['dir', 'file-217.txt'])
    )
    assert.equal(new TextDecoder().decode(await collect(file.body)), 'file 217')
    assert.equal(
      a.web.log.filter((entry) => entry.kind !== 'routing').length,
      1
    )
    assert.equal(
      await code(a.gateway.stat(hamt.root, ['dir', 'file-999.txt'])),
      'not-found'
    )
    const listed = []
    for await (const batch of a.gateway.tree(hamt.root, ['dir']))
      listed.push(...batch)
    assert.equal(listed.length, 300)

    const legacy = await buildDag({ 'a/b.bin': big }, { legacy: true })
    assert.equal(legacy.root.version, 0)
    const b = setup(legacy)
    assert.deepEqual(
      await collect(
        opened(await b.gateway.open(legacy.root, ['a', 'b.bin'])).body
      ),
      big
    )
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
    assert.deepEqual(parseRange('bytes=0-99'), { first: 0, last: 99 })
    assert.deepEqual(parseRange('bytes=5-'), { first: 5, last: undefined })
    assert.deepEqual(parseRange('bytes=-20'), { suffix: 20 })
    assert.equal(parseRange('bytes=0-1,5-6'), undefined)
    assert.equal(parseRange('bytes=9-2'), undefined)
    assert.equal(parseRange(null), undefined)
  })
})
