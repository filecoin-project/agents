import { CarReader } from '@ipld/car'
import { CID } from 'multiformats/cid'
import { create as createDigest } from 'multiformats/hashes/digest'
import { describe, expect, it } from 'vitest'
import { RetrievalError } from '../src/ipfs/errors.ts'
import { Gateway, type OpenFile } from '../src/ipfs/gateway.ts'
import { blockKey, Network } from '../src/ipfs/network.ts'
import { CarIndexer } from '../src/piece/car-index.ts'
import {
  type PieceSource,
  parseNetwork,
  pieceSources,
  providerBase,
} from '../src/piece/lookup.ts'
import {
  type LoaderOptions,
  PieceLoader,
  VerifiedPiece,
} from '../src/piece/piece.ts'
import {
  originUrl,
  parseAddressInput,
  parseSiteHost,
} from '../src/shared/address.ts'
import {
  isLegacyPiece,
  type Piece,
  parsePiece,
  parsePieceLabel,
  pieceLabel,
  pieceUrl,
} from '../src/shared/piece.ts'
import { buildDag, collect, pattern } from './helpers/fixture.ts'
import {
  API,
  carOf,
  fakePieceWeb,
  memoryPieceStore,
  type PieceWebOptions,
  pieceOf,
  ROUTER,
  type StoredPiece,
} from './helpers/pieces.ts'

/** A PieceCID v2 from the retrieval docs, and a legacy PieceCID v1. */
const V2 =
  'bafkzcibf66qywaqt24rdbkxyurs2flo3niqrimsa2lffg4kskaawgzf4u26pfkpl2iua'
const V1 = 'baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq'

const SP1 = 'https://sp1.test'
const SP2 = 'https://sp2.test'
const SP3 = 'https://sp3.test'

const dag = await buildDag({
  'index.html': '<!doctype html><title>piece site</title>',
  'docs/readme.md': '# Read me\n',
  'data.bin': pattern(90_000, 3),
})
const car = pieceOf(await carOf(dag, true))
const png = new Uint8Array(40_000)
png.set(pattern(40_000, 5))
png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const file = pieceOf(png)

const info = (piece: StoredPiece): Piece => parsePiece(piece.cid) as Piece

/** A loader over a fake web, with chunks small enough that a piece has several. */
function loaderFor(
  piece: StoredPiece,
  web: PieceWebOptions,
  options: Partial<LoaderOptions> = {}
) {
  const fake = fakePieceWeb([car, file], web)
  const store = options.store ?? memoryPieceStore()
  const loader = new PieceLoader(info(piece), {
    store,
    api: API,
    routers: [ROUTER],
    fetch: fake.fetch,
    chunkBytes: 16 * 1024,
    stallMs: 200,
    ...options,
  })
  return {
    loader,
    store: store as ReturnType<typeof memoryPieceStore>,
    ...fake,
  }
}

/** One provider that the API's mainnet index lists for a piece. */
const indexed = (
  piece: StoredPiece,
  ...origins: string[]
): PieceWebOptions['index'] => ({
  mainnet: { [piece.cid.toString()]: origins },
})

describe('piece addresses', () => {
  it('reads the size of a piece from its PieceCID v2', () => {
    for (const size of [65, 127, 128, 1000, 2 ** 20, 3_000_000]) {
      const piece = pieceOf(new Uint8Array(size).fill(size % 251))
      expect(parsePiece(piece.cid)?.size).toBe(size)
    }
    expect(parsePiece(CID.parse(V2))?.size).toBe(12_267_273)
    expect(parsePiece(CID.parse(V1))).toBeUndefined()
    expect(parsePiece(dag.root)).toBeUndefined()
  })

  it('rejects a tree that is taller than its data needs', () => {
    const piece = parsePiece(CID.parse(V2)) as Piece
    /** The same data and root under a tree one level taller, which FRC-0069 does not allow. */
    const taller = (padding: number, height: number): CID => {
      const varint: number[] = []
      for (let rest = padding; ; rest = Math.floor(rest / 128)) {
        varint.push(rest < 128 ? rest : (rest % 128) | 0x80)
        if (rest < 128) break
      }
      const root = piece.cid.multihash.digest.slice(-32)
      return CID.createV1(
        0x55,
        createDigest(0x1011, Uint8Array.of(...varint, height, ...root))
      )
    }
    const capacity = 2 ** (piece.height - 2) * 127
    expect(parsePiece(taller(piece.padding, piece.height))?.size).toBe(
      piece.size
    )
    expect(
      parsePiece(taller(piece.padding + capacity, piece.height + 1))
    ).toBeUndefined()
    expect(
      parseAddressInput(
        taller(piece.padding + capacity, piece.height + 1).toString()
      )?.kind
    ).not.toBe('piece')
  })

  it('turns a PieceCID into a DNS label and back', () => {
    const cids = [
      CID.parse(V2),
      ...[65, 127, 128, 129, 1000, 2 ** 20, 3_000_000].map(
        (size) => pieceOf(new Uint8Array(size).fill(1)).cid
      ),
    ]
    for (const cid of cids) {
      const label = pieceLabel(cid) as string
      expect(label).toMatch(/^p[0-9a-z]+$/)
      expect(label.length).toBeLessThanOrEqual(63)
      expect(parsePieceLabel(label)?.toString()).toBe(cid.toString())
      expect(parseSiteHost(`${label}.filecoin.page`)).toMatchObject({
        kind: 'piece',
        base: 'filecoin.page',
      })
    }
    expect(pieceLabel(dag.root)).toBeUndefined()
  })

  it('reads only labels that it wrote', () => {
    const label = pieceLabel(CID.parse(V2)) as string
    // No CID label and no DNSLink label is a piece label.
    expect(parsePieceLabel(dag.root.toString())).toBeUndefined()
    expect(parsePieceLabel('docs-ipfs-tech')).toBeUndefined()
    expect(parsePieceLabel('p')).toBeUndefined()
    expect(parsePieceLabel('peerpad')).toBeUndefined()
    expect(parsePieceLabel(`${label}0`)).toBeUndefined()
    // A second spelling of the same digest is not a second origin.
    expect(parsePieceLabel(`p0${label.slice(1)}`)).toBeUndefined()
    expect(parseSiteHost('www.filecoin.page')).toBeUndefined()
  })

  it('tells a legacy PieceCID v1 apart', () => {
    expect(isLegacyPiece(CID.parse(V1))).toBe(true)
    expect(isLegacyPiece(CID.parse(V2))).toBe(false)
    expect(parseAddressInput(V1)).toStrictEqual({ kind: 'legacy-piece' })
    expect(parseAddressInput(`https://sp.example/piece/${V1}`)).toStrictEqual({
      kind: 'legacy-piece',
    })
    expect(() => pieceUrl(CID.parse(V1), 'filecoin.page', 'https:')).toThrow(
      RangeError
    )
  })

  it('reads a piece from what a user pastes', () => {
    const cid = CID.parse(V2)
    const label = pieceLabel(cid)
    expect(parseAddressInput(V2)).toMatchObject({ kind: 'piece', rest: '/' })
    expect(parseAddressInput(`${V2}/docs/a.md`)).toMatchObject({
      kind: 'piece',
      rest: '/docs/a.md',
    })
    // A provider's URL names the provider as the place to ask.
    for (const route of ['piece', 'public'])
      expect(
        parseAddressInput(`https://SP.example:8443/${route}/${V2}`)
      ).toMatchObject({
        kind: 'piece',
        rest: '/?provider=https%3A%2F%2Fsp.example%3A8443',
      })
    expect(
      parseAddressInput(`https://api.filecoin.io/get/${V2}?network=calibration`)
    ).toMatchObject({ kind: 'piece', rest: '/?network=calibration' })
    expect(parseAddressInput(`/piece/${V2}`)).toMatchObject({
      kind: 'piece',
      rest: '/',
    })
    // The API's URL keeps the provider number it names, and nothing else.
    expect(
      parseAddressInput(
        `https://api.filecoin.io/get/${V2}?network=calibration&provider=12&browser=true`
      )
    ).toMatchObject({
      kind: 'piece',
      rest: '/?network=calibration&provider=12',
    })
    expect(
      parseAddressInput(
        `https://api.filecoin.io/get/${V2}?provider=https://x.example`
      )
    ).toMatchObject({ kind: 'piece', rest: '/' })
    // This gateway's own link keeps its path and its hints.
    expect(
      parseAddressInput(
        `https://filecoin.page/piece/${V2}?provider=https://sp.example&network=calibration`,
        'filecoin.page'
      )
    ).toMatchObject({
      kind: 'piece',
      rest: '/?provider=https://sp.example&network=calibration',
    })
    expect(
      parseAddressInput(
        `https://filecoin.page/piece/${V2}/docs/a.md?x=1`,
        'filecoin.page'
      )
    ).toMatchObject({ kind: 'piece', rest: '/docs/a.md?x=1' })
    expect(
      parseAddressInput(`https://${label}.filecoin.page/a?x=1`, 'filecoin.page')
    ).toMatchObject({ kind: 'piece', rest: '/a?x=1' })
    // The same host on another gateway is just a name.
    expect(
      parseAddressInput(`https://${label}.example.org/`, 'filecoin.page')?.kind
    ).toBe('dnslink')
    // A path that names no piece is still read as a name.
    expect(parseAddressInput('example.com/get/started')).toMatchObject({
      kind: 'dnslink',
    })
    expect(originUrl(cid, 'filecoin.page', 'https:', '/x')).toBe(
      `https://${label}.filecoin.page/x`
    )
    expect(originUrl(dag.root, 'filecoin.page', 'https:')).toBe(
      `https://${dag.root}.filecoin.page/`
    )
  })
})

describe('piece lookup', () => {
  const all = async (
    web: PieceWebOptions,
    options: { networks?: ('mainnet' | 'calibration')[]; hint?: string } = {}
  ): Promise<PieceSource[]> => {
    const { fetch } = fakePieceWeb([car], web)
    const found: PieceSource[] = []
    for await (const source of pieceSources(car.cid, {
      api: API,
      networks: options.networks ?? ['mainnet', 'calibration'],
      routers: [ROUTER],
      hint: options.hint,
      fetch,
    }))
      found.push(source)
    return found
  }
  const providers = { [SP1]: {}, [SP2]: {}, [SP3]: {} }

  it('asks the API first, then its index, then IPNI, then the hint', async () => {
    const key = car.cid.toString()
    const found = await all(
      {
        providers,
        index: { mainnet: { [key]: [SP1] }, calibration: { [key]: [SP2] } },
        ipni: { [key]: [SP3, SP1] },
      },
      { hint: 'https://sp4.test/base/' }
    )
    expect(found.map((source) => [source.via, source.origin])).toStrictEqual([
      ['api', undefined],
      ['index', SP1],
      ['api', undefined],
      ['index', SP2],
      // SP1 is listed twice and asked once.
      ['ipni', SP3],
      ['hint', 'https://sp4.test'],
    ])
    expect(found[0]?.urls).toStrictEqual([`${API}/get/${key}?network=mainnet`])
    expect(found[1]?.urls).toStrictEqual([
      `${SP1}/public/${key}`,
      `${SP1}/piece/${key}`,
    ])
    expect(found.at(-1)?.urls[0]).toBe(`https://sp4.test/base/public/${key}`)
  })

  it('passes a provider number to the API', async () => {
    const key = car.cid.toString()
    const found: PieceSource[] = []
    for await (const source of pieceSources(car.cid, {
      api: API,
      networks: ['calibration'],
      routers: [],
      providerId: '12',
      fetch: fakePieceWeb([car], { providers }).fetch,
    }))
      found.push(source)
    expect(found[0]?.urls).toStrictEqual([
      `${API}/get/${key}?network=calibration&provider=12`,
    ])
  })

  it('asks one network when the link names it', async () => {
    const key = car.cid.toString()
    const found = await all(
      { providers, index: { calibration: { [key]: [SP2] } } },
      { networks: ['calibration'] }
    )
    expect(found.map((source) => source.via)).toStrictEqual(['api', 'index'])
    expect(found[0]?.urls[0]).toContain('network=calibration')
  })

  it('reads the link parameters strictly', () => {
    expect(parseNetwork('calibration')).toBe('calibration')
    expect(parseNetwork('devnet')).toBeUndefined()
    expect(parseNetwork(null)).toBeUndefined()
    expect(providerBase('https://sp.example/')).toBe('https://sp.example')
    expect(providerBase('http://sp.example')).toBeUndefined()
    expect(providerBase('http://sp.example', true)).toBe('http://sp.example')
    expect(providerBase('https://user:pass@sp.example')).toBeUndefined()
    expect(providerBase('javascript:alert(1)')).toBeUndefined()
    expect(providerBase('sp.example')).toBeUndefined()
  })
})

describe('CAR index', () => {
  it('finds every block, however the bytes are cut', async () => {
    const reader = await CarReader.fromBytes(car.bytes)
    for (const step of [1, 7, 4096, car.bytes.length]) {
      const indexer = new CarIndexer()
      for (let at = 0; at < car.bytes.length; at += step)
        indexer.push(car.bytes.subarray(at, at + step))
      expect(indexer.complete).toBe(true)
      expect(indexer.roots?.map(String)).toStrictEqual([dag.root.toString()])
      let count = 0
      for await (const block of reader.blocks()) {
        count++
        const [offset, length] = indexer.index.get(blockKey(block.cid)) ?? []
        expect(
          car.bytes.subarray(offset, (offset ?? 0) + (length ?? 0))
        ).toStrictEqual(block.bytes)
      }
      expect(indexer.index.size).toBe(count)
    }
  })

  it('gives up on bytes that are no CAR, and on a CAR that is cut', () => {
    const other = new CarIndexer()
    other.push(file.bytes)
    expect(other.failed).toBe(true)
    expect(other.complete).toBe(false)
    const cut = new CarIndexer()
    cut.push(car.bytes.subarray(0, car.bytes.length - 10))
    expect(cut.failed).toBe(false)
    expect(cut.complete).toBe(false)
  })
})

describe('piece loader', () => {
  it('serves a CAR from the checked piece, and asks no provider for blocks', async () => {
    const { loader, log } = loaderFor(car, {
      providers: { [SP1]: {} },
      index: indexed(car, SP1),
    })
    const loaded = (await loader.load()) as VerifiedPiece
    expect(loaded).toBeInstanceOf(VerifiedPiece)
    expect(loaded.kind).toBe('car')
    expect(loaded.root?.toString()).toBe(dag.root.toString())
    expect(loaded.provider).toBe(SP1)
    expect(loader.status).toStrictEqual({
      phase: 'ready',
      kind: 'car',
      provider: SP1,
      size: car.bytes.length,
    })
    // One request: the API's route, which redirects to the provider.
    expect(log).toStrictEqual([
      `${API}/get/${car.cid}?network=mainnet`,
      `${SP1}/piece/${car.cid}`,
      `${SP1}/public/${car.cid}`,
    ])
    const requests: string[] = []
    const gateway = new Gateway(
      new Network({
        routers: [],
        store: loaded.blocks,
        fetch: (async (input: string) => {
          requests.push(input)
          throw new TypeError('no network')
        }) as typeof fetch,
      })
    )
    const root = loaded.root as CID
    expect(await gateway.stat(root, [])).toMatchObject({
      kind: 'directory',
      index: true,
    })
    const opened = (await gateway.open(root, ['data.bin'], {
      range: { first: 1000, last: 80_999 },
    })) as OpenFile
    expect(await collect(opened.body)).toStrictEqual(
      pattern(90_000, 3).subarray(1000, 81_000)
    )
    const listed: string[] = []
    for await (const batch of gateway.tree(root, []))
      listed.push(...batch.map((entry) => entry.path))
    expect(listed.sort()).toStrictEqual([
      'data.bin',
      'docs',
      'docs/readme.md',
      'index.html',
    ])
    await expect(gateway.stat(root, ['missing'])).rejects.toMatchObject({
      code: 'not-found',
    })
    expect(requests).toStrictEqual([])
  })

  it('serves any other piece as one file, with ranges', async () => {
    const { loader } = loaderFor(file, {
      providers: { [SP1]: {} },
      index: indexed(file, SP1),
    })
    const loaded = (await loader.load()) as VerifiedPiece
    expect(loaded.kind).toBe('file')
    expect(loaded.root).toBeUndefined()
    expect(loaded.type).toBe('image/png')
    expect(await collect(loaded.stream(0, file.bytes.length))).toStrictEqual(
      file.bytes
    )
    // A range that crosses two chunk boundaries.
    expect(await collect(loaded.stream(16_000, 33_000))).toStrictEqual(
      file.bytes.subarray(16_000, 33_000)
    )
    expect(await loaded.bytes(39_990, 40_000)).toStrictEqual(
      file.bytes.subarray(39_990)
    )
  })

  it('moves to the next provider when one sends other bytes', async () => {
    const { loader, store } = loaderFor(file, {
      providers: { [SP1]: { corrupt: true }, [SP2]: {} },
      index: indexed(file, SP1, SP2),
    })
    const loaded = (await loader.load()) as VerifiedPiece
    expect(loaded.provider).toBe(SP2)
    // Only the copy that matched is kept.
    const ids = new Set(
      [...store.map.keys()]
        .filter((key) => key.startsWith('chunk/'))
        .map((key) => key.split('/')[1])
    )
    expect(ids.size).toBe(1)
  })

  it('fails when every provider sends other bytes', async () => {
    const { loader, store } = loaderFor(file, {
      providers: { [SP1]: { corrupt: true }, [SP2]: { extra: 5 } },
      index: indexed(file, SP1, SP2),
    })
    await expect(loader.load()).rejects.toMatchObject({ code: 'bad-piece' })
    expect(loader.status).toMatchObject({
      phase: 'failed',
      error: { code: 'bad-piece' },
    })
    expect(store.map.size).toBe(0)
  })

  it('moves on from a piece that is cut short, a stall, and a provider that is down', async () => {
    for (const bad of [{ cut: 100 }, { stall: true }, { down: true }]) {
      const { loader } = loaderFor(file, {
        providers: { [SP1]: bad, [SP2]: {} },
        index: indexed(file, SP1, SP2),
      })
      const loaded = (await loader.load()) as VerifiedPiece
      expect(loaded.provider).toBe(SP2)
    }
  })

  it('asks the older route of a provider without /public/', async () => {
    const { loader, log } = loaderFor(
      file,
      { providers: { [SP1]: { old: true } } },
      {}
    )
    const loaded = (await loader.load({ hint: SP1 })) as VerifiedPiece
    expect(loaded.provider).toBe(SP1)
    expect(log.slice(-2)).toStrictEqual([
      `${SP1}/public/${file.cid}`,
      `${SP1}/piece/${file.cid}`,
    ])
  })

  it('tries calibration when mainnet has no copy, and only the named network otherwise', async () => {
    const web: PieceWebOptions = {
      providers: { [SP1]: {} },
      index: { calibration: { [file.cid.toString()]: [SP1] } },
    }
    const both = loaderFor(file, web)
    expect(((await both.loader.load()) as VerifiedPiece).provider).toBe(SP1)
    const mainnet = loaderFor(file, web)
    await expect(
      mainnet.loader.load({ network: 'mainnet' })
    ).rejects.toMatchObject({ code: 'no-piece' })
  })

  it('says when providers list a piece and none returns it', async () => {
    const { loader } = loaderFor(file, {
      providers: { [SP1]: { down: true } },
      index: indexed(file, SP1),
    })
    await expect(loader.load()).rejects.toMatchObject({ code: 'unavailable' })
    // A later call starts again.
    await expect(loader.load()).rejects.toBeInstanceOf(RetrievalError)
  })

  it('does not download a piece over the cap, and offers the provider link', async () => {
    const { loader, log, store } = loaderFor(
      file,
      { providers: { [SP1]: {} }, index: indexed(file, SP1) },
      { maxBytes: 10_000 }
    )
    await expect(loader.load()).rejects.toMatchObject({
      code: 'too-large',
      direct: `${SP1}/public/${file.cid}`,
    })
    expect(loader.status).toMatchObject({
      phase: 'failed',
      error: { code: 'too-large', direct: `${SP1}/public/${file.cid}` },
    })
    expect(log.every((line) => line.startsWith('HEAD '))).toBe(true)
    expect(store.map.size).toBe(0)
  })

  it('does not download a piece the browser has no room for', async () => {
    const { loader } = loaderFor(
      file,
      { providers: { [SP1]: {} }, index: indexed(file, SP1) },
      { free: async () => 1000 }
    )
    await expect(loader.load()).rejects.toMatchObject({ code: 'no-space' })
  })

  it('offers the provider link when the storage fills during the download', async () => {
    const { loader, store } = loaderFor(file, {
      providers: { [SP1]: {} },
      index: indexed(file, SP1),
    })
    store.set = async () => {
      throw new DOMException('full', 'QuotaExceededError')
    }
    await expect(loader.load()).rejects.toMatchObject({
      code: 'no-space',
      direct: `${SP1}/public/${file.cid}`,
    })
    expect(loader.status).toMatchObject({
      phase: 'failed',
      error: { code: 'no-space', direct: `${SP1}/public/${file.cid}` },
    })
  })

  it('sends a CAR to the origin of its root when a router lists a gateway for it', async () => {
    const asked: string[] = []
    const { loader, store } = loaderFor(
      car,
      { providers: { [SP1]: {} }, index: indexed(car, SP1) },
      {
        listed: async (root) => {
          asked.push(root.toString())
          return true
        },
      }
    )
    const loaded = await loader.load()
    expect(loaded).toMatchObject({ provider: SP1 })
    expect((loaded as { redirect: CID }).redirect.toString()).toBe(
      dag.root.toString()
    )
    expect(asked).toStrictEqual([dag.root.toString()])
    expect(loader.status).toStrictEqual({
      phase: 'redirect',
      root: dag.root.toString(),
      provider: SP1,
    })
    expect(loader.verified).toBeUndefined()
    // Nothing of the piece is kept.
    expect(store.map.size).toBe(0)
  })

  it('serves a CAR from the piece when no router lists its root, and never asks for a file', async () => {
    const asked: string[] = []
    const listed = async (root: CID): Promise<boolean> => {
      asked.push(root.toString())
      return false
    }
    const web = (piece: StoredPiece): PieceWebOptions => ({
      providers: { [SP1]: {} },
      index: indexed(piece, SP1),
    })
    const first = loaderFor(car, web(car), { listed })
    expect(await first.loader.load()).toBeInstanceOf(VerifiedPiece)
    const second = loaderFor(file, web(file), { listed })
    expect(await second.loader.load()).toBeInstanceOf(VerifiedPiece)
    expect(asked).toStrictEqual([dag.root.toString()])
  })

  it('checks the stored copy again in a new worker, and asks no provider', async () => {
    const web: PieceWebOptions = {
      providers: { [SP1]: {} },
      index: indexed(car, SP1),
    }
    const first = loaderFor(car, web)
    await first.loader.load()
    const second = loaderFor(car, web, { store: first.store })
    const loaded = (await second.loader.load()) as VerifiedPiece
    expect(loaded.kind).toBe('car')
    expect(loaded.provider).toBe(SP1)
    expect(second.log).toStrictEqual([])
  })

  it('fetches again when the stored copy was changed', async () => {
    const web: PieceWebOptions = {
      providers: { [SP1]: {} },
      index: indexed(file, SP1),
    }
    const first = loaderFor(file, web)
    await first.loader.load()
    const [key] = [...first.store.map.keys()].filter((name) =>
      name.startsWith('chunk/')
    )
    const chunk = (first.store.map.get(key as string) as Uint8Array).slice()
    chunk[9] = (chunk[9] as number) ^ 1
    first.store.map.set(key as string, chunk)
    const second = loaderFor(file, web, { store: first.store })
    const loaded = (await second.loader.load()) as VerifiedPiece
    expect(second.log.length).toBeGreaterThan(0)
    expect(await collect(loaded.stream(0, file.bytes.length))).toStrictEqual(
      file.bytes
    )
  })

  it('refuses a chunk that changed after the check, and loads the piece again', async () => {
    const { loader, store } = loaderFor(file, {
      providers: { [SP1]: {} },
      index: indexed(file, SP1),
    })
    const loaded = (await loader.load()) as VerifiedPiece
    for (const key of store.map.keys())
      if (key.startsWith('chunk/'))
        store.map.set(key, new Uint8Array(16 * 1024).fill(0x41))
    // Read the stream directly: Chromium's Response hides a stream's error behind "Failed to fetch".
    await expect(
      loaded.stream(0, file.bytes.length).getReader().read()
    ).rejects.toMatchObject({ code: 'bad-piece' })
    expect(loader.verified).toBeUndefined()
    const again = (await loader.load()) as VerifiedPiece
    expect(again).not.toBe(loaded)
    expect(await collect(again.stream(0, file.bytes.length))).toStrictEqual(
      file.bytes
    )
  })

  it('shares one download between calls', async () => {
    const { loader, log } = loaderFor(file, {
      providers: { [SP1]: {} },
      index: indexed(file, SP1),
    })
    const [first, second] = await Promise.all([loader.load(), loader.load()])
    expect(first).toBe(second)
    expect(await loader.load()).toBe(first)
    expect(log.filter((line) => line.includes('/public/'))).toHaveLength(1)
  })
})
