import {
  type Cid,
  createCidV1,
  DAG_PB_CODEC,
  hashBlock,
  IDENTITY_CODE,
  parseCid,
  RAW_CODEC,
} from '@filecoin-project/unixfs'
import { CarReader as RefCarReader, CarWriter as RefCarWriter } from '@ipld/car'
import { encode as refCborEncode } from '@ipld/dag-cbor'
import { assert, describe, expect, it } from 'vitest'
import {
  CarError,
  type CarIndexEntry,
  CarIndexer,
  carByteLength,
  carHeaderLength,
  carSectionLength,
  decodeCar,
  decodeCarHeader,
  decodeCarHeaderBody,
  encodeCar,
  encodeCarHeader,
  encodeCarSection,
  encodeCarSectionHeader,
  openCar,
  readCar,
  readCarVarint,
  writeCar,
} from '../src/index.ts'

async function collect(
  iterable: AsyncIterable<Uint8Array>
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of iterable) {
    chunks.push(chunk)
    total += chunk.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function makePattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  let x = seed >>> 0
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0
    out[i] = x >>> 24
  }
  return out
}

async function encodeWithRef(
  roots: Cid[],
  blocks: { cid: Cid; bytes: Uint8Array }[]
): Promise<Uint8Array> {
  const { writer, out } = RefCarWriter.create(roots as never)
  const reading = collect(out)
  for (const block of blocks) {
    await writer.put(block as never)
  }
  await writer.close()
  return reading
}

describe('CARv1 header codec', () => {
  it('matches @ipld/car and @ipld/dag-cbor byte-for-byte across 0, 1, 2, 25, and 300 roots', async () => {
    const v0 = parseCid('QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn')
    const v1Raw = await hashBlock(Uint8Array.of(1), RAW_CODEC)
    const v1Pb = await hashBlock(Uint8Array.of(2), DAG_PB_CODEC)
    const idCid = createCidV1(RAW_CODEC, Uint8Array.of(9, 8, 7), IDENTITY_CODE)

    const rootSets: Cid[][] = [
      [],
      [v1Pb],
      [v0, v1Raw, idCid],
      Array.from({ length: 25 }, (_, i) => (i % 2 === 0 ? v1Raw : v0)),
      Array.from({ length: 300 }, (_, i) => (i % 3 === 0 ? v1Pb : v1Raw)),
    ]

    for (const roots of rootSets) {
      const refCar = await encodeWithRef(roots, [])
      const ours = encodeCarHeader(roots)
      assert.deepEqual(ours, refCar)
      assert.strictEqual(carHeaderLength(roots), refCar.length)

      const { header, nextOffset } = decodeCarHeader(ours)
      assert.strictEqual(header.version, 1)
      assert.strictEqual(nextOffset, ours.length)
      assert.deepEqual(
        header.roots.map((r) => r.toString()),
        roots.map((r) => r.toString())
      )
    }
  })

  it('accepts version-before-roots key order and rejects invalid or CARv2 headers', async () => {
    const root = await hashBlock(Uint8Array.of(1, 2), RAW_CODEC)

    // Non-canonical order: "version" before "roots" (valid CARv1).
    const bodyVersionFirst = new Uint8Array([
      0xa2,
      0x67,
      ...new TextEncoder().encode('version'),
      0x01,
      0x65,
      ...new TextEncoder().encode('roots'),
      0x81,
      0xd8,
      0x2a,
      0x58,
      root.bytes.length + 1,
      0x00,
      ...root.bytes,
    ])
    const decoded = decodeCarHeaderBody(bodyVersionFirst)
    assert.strictEqual(decoded.version, 1)
    assert.strictEqual(decoded.roots.length, 1)
    assert.strictEqual(decoded.roots[0]?.toString(), root.toString())

    // CARv2 pragma: `{ version: 2 }` -> unsupported-version.
    const carV2Pragma = refCborEncode({ version: 2 })
    expect(() => decodeCarHeaderBody(carV2Pragma)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError &&
          err.code === 'unsupported-version' &&
          /Invalid CAR version: 2 \(expected 1\)/.test(err.message)
      )
    )

    // Unknown extra key -> invalid-header.
    const extraKey = refCborEncode({ extra: 1, roots: [root], version: 1 })
    expect(() => decodeCarHeaderBody(extraKey)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError && err.code === 'invalid-header'
      )
    )

    // Missing roots or missing version -> invalid-header.
    expect(() => decodeCarHeaderBody(refCborEncode({ version: 1 }))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError && err.code === 'invalid-header'
      )
    )
    expect(() => decodeCarHeaderBody(refCborEncode({ roots: [root] }))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError && err.code === 'invalid-header'
      )
    )

    // Non-map CBOR -> invalid-header.
    expect(() => decodeCarHeaderBody(refCborEncode([1, 2, 3]))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError && err.code === 'invalid-header'
      )
    )

    // Trailing bytes after valid CBOR map -> invalid-header.
    const valid = encodeCarHeader([root])
    const [bodyLen, prefixLen] = readCarVarint(valid, 0) as [number, number]
    const withTrail = new Uint8Array(bodyLen + 1)
    withTrail.set(valid.subarray(prefixLen), 0)
    withTrail[bodyLen] = 0x00
    expect(() => decodeCarHeaderBody(withTrail)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError && err.code === 'invalid-header'
      )
    )

    // Header over maxHeaderBytes -> header-too-large before reading body.
    const oversized = new Uint8Array([0x81, 0x80, 0x04]) // 65537
    expect(() => decodeCarHeader(oversized, { maxHeaderBytes: 65536 })).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof CarError &&
          err.code === 'header-too-large' &&
          /CAR header of length 65537 exceeds maxAllowedHeaderSize of 65536/.test(
            err.message
          )
      )
    )
  })
})

describe('CARv1 encode, decode, streaming reader, and indexer', () => {
  it('matches @ipld/car byte-for-byte on encodeCar, writeCar, decodeCar, openCar, and CarIndexer', async () => {
    const rawBlocks = [
      makePattern(0, 1),
      makePattern(17, 2),
      makePattern(1024, 3),
      makePattern(65_537, 4),
    ]
    const blocks = await Promise.all(
      rawBlocks.map(async (bytes, index) => {
        const cid = await hashBlock(
          bytes,
          index === 0 ? DAG_PB_CODEC : RAW_CODEC
        )
        return { cid, bytes }
      })
    )
    const firstBlock = blocks[0]
    assert.ok(firstBlock)
    const roots = [firstBlock.cid]

    const refBytes = await encodeWithRef(roots, blocks)
    const encoded = encodeCar(roots, blocks)
    const streamed = await collect(writeCar(roots, blocks))

    assert.deepEqual(encoded, refBytes)
    assert.deepEqual(streamed, refBytes)
    assert.strictEqual(carByteLength(roots, blocks), refBytes.length)

    // Verify @ipld/car reads our output cleanly.
    const refReader = await RefCarReader.fromBytes(encoded)
    assert.deepEqual(
      (await refReader.getRoots()).map((r) => r.toString()),
      roots.map((r) => r.toString())
    )

    // Synchronous decodeCar.
    const sync = decodeCar(encoded)
    assert.deepEqual(
      sync.roots.map((r) => r.toString()),
      roots.map((r) => r.toString())
    )
    assert.strictEqual(sync.blocks.length, blocks.length)
    for (let i = 0; i < blocks.length; i++) {
      const expected = blocks[i]
      const actual = sync.blocks[i]
      assert.ok(expected && actual)
      assert.strictEqual(actual.cid.toString(), expected.cid.toString())
      assert.deepEqual(actual.bytes, expected.bytes)
      assert.strictEqual(
        carSectionLength(expected.cid, expected.bytes.length),
        encodeCarSection(expected.cid, expected.bytes).length
      )
      const secHead = encodeCarSectionHeader(
        expected.cid,
        expected.bytes.length
      )
      assert.deepEqual(
        new Uint8Array([...secHead, ...expected.bytes]),
        encodeCarSection(expected.cid, expected.bytes)
      )
    }

    // Streaming openCar across awkward chunk splits (1-byte, 7-byte, and reused scratch buffer).
    for (const chunkSize of [1, 7, 4096]) {
      const scratch = new Uint8Array(chunkSize)
      async function* reusedChunks(): AsyncGenerator<Uint8Array> {
        for (let off = 0; off < encoded.length; off += chunkSize) {
          await Promise.resolve()
          const end = Math.min(off + chunkSize, encoded.length)
          const slice = encoded.subarray(off, end)
          scratch.set(slice, 0)
          yield scratch.subarray(0, slice.length)
        }
      }
      const reader = await openCar(reusedChunks())
      assert.deepEqual(
        reader.roots.map((r) => r.toString()),
        roots.map((r) => r.toString())
      )
      const got: { cid: string; bytes: Uint8Array }[] = []
      for await (const block of reader.blocks()) {
        got.push({ cid: block.cid.toString(), bytes: block.bytes })
      }
      assert.strictEqual(got.length, blocks.length)
      for (let i = 0; i < blocks.length; i++) {
        const expected = blocks[i]
        const actual = got[i]
        assert.ok(expected && actual)
        assert.strictEqual(actual.cid, expected.cid.toString())
        assert.deepEqual(actual.bytes, expected.bytes)
      }
    }

    // ReadableStream + readCar + early break cancels and unlocks the stream.
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let off = 0; off < encoded.length; off += 13) {
          controller.enqueue(encoded.subarray(off, off + 13))
        }
        controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    let count = 0
    for await (const block of readCar(stream)) {
      assert.strictEqual(block.cid.toString(), firstBlock.cid.toString())
      count++
      break
    }
    assert.strictEqual(count, 1)
    assert.strictEqual(cancelled, true)
    assert.strictEqual(stream.locked, false)

    // Incremental CarIndexer across chunk sizes (1-byte, 19-byte, whole).
    for (const chunkSize of [1, 19, encoded.length]) {
      const indexer = new CarIndexer()
      const entries: CarIndexEntry[] = []
      for (let off = 0; off < encoded.length; off += chunkSize) {
        indexer.push(encoded.subarray(off, off + chunkSize), (entry) =>
          entries.push(entry)
        )
      }
      assert.strictEqual(indexer.failed, false)
      assert.strictEqual(indexer.complete, true)
      assert.deepEqual(
        indexer.roots?.map((r) => r.toString()),
        roots.map((r) => r.toString())
      )
      assert.strictEqual(entries.length, blocks.length)
      for (let i = 0; i < blocks.length; i++) {
        const expected = blocks[i]
        const entry = entries[i]
        assert.ok(expected && entry)
        assert.strictEqual(entry.cid.toString(), expected.cid.toString())
        assert.strictEqual(entry.length, expected.bytes.length)
        assert.deepEqual(
          encoded.subarray(entry.offset, entry.offset + entry.length),
          expected.bytes
        )
      }
    }
  })

  it('rejects oversized sections, non-minimal varints, and truncated streams before buffering', async () => {
    const cid = await hashBlock(Uint8Array.of(1), RAW_CODEC)
    const header = encodeCarHeader([cid])

    // Section declaring 8 MiB + 1 bytes with no payload following: must fail immediately.
    const oversizedSection = new Uint8Array([
      ...header,
      0x81,
      0x80,
      0x80,
      0x04, // 8_388_609
    ])
    const reader = await openCar(oversizedSection, {
      maxSectionBytes: 8 * 1024 * 1024,
    })
    await expect(() => reader.next()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CarError &&
        err.code === 'section-too-large' &&
        /CAR section of length 8388609 exceeds maxAllowedSectionSize of 8388608/.test(
          err.message
        )
    )

    // Non-minimal section varint (0x81 0x00 instead of 0x01).
    const nonMinimal = new Uint8Array([...header, 0x81, 0x00, 0x00])
    await expect(async () => {
      for await (const _ of readCar(nonMinimal)) {
        // never reached
      }
    }).rejects.toSatisfy(
      (err: unknown) => err instanceof CarError && err.code === 'invalid-varint'
    )

    // Truncated inside a section.
    const valid = encodeCar([cid], [{ cid, bytes: Uint8Array.of(1, 2, 3, 4) }])
    const truncated = valid.subarray(0, valid.length - 1)
    expect(() => decodeCar(truncated)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof CarError && err.code === 'truncated'
      )
    )
    const indexer = new CarIndexer()
    indexer.push(truncated)
    assert.strictEqual(indexer.failed, false)
    assert.strictEqual(indexer.complete, false)
  })

  it('rejects headers declaring more roots than fit in the header bytes without large allocation', () => {
    // 21-byte CBOR body declaring 30,000,000 roots.
    const crafted = new Uint8Array([
      0xa2,
      0x65,
      0x72,
      0x6f,
      0x6f,
      0x74,
      0x73, // "roots"
      0x9a,
      0x01,
      0xc9,
      0xc3,
      0x80, // array(30_000_000)
      0x67,
      0x76,
      0x65,
      0x72,
      0x73,
      0x69,
      0x6f,
      0x6e, // "version"
      0x01,
    ])
    expect(() => decodeCarHeaderBody(crafted)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof CarError && err.code === 'truncated'
      )
    )
    const framed = new Uint8Array([crafted.length, ...crafted])
    const indexer = new CarIndexer()
    indexer.push(framed)
    assert.strictEqual(indexer.failed, true)
    assert.strictEqual(indexer.error?.code, 'truncated')
  })

  it('bounds streaming slow-path CID varint reads to sectionLen without stalling', async () => {
    const cid = await hashBlock(Uint8Array.of(1), RAW_CODEC)
    const header = encodeCarHeader([cid])

    // Section declares length 2 with bytes [0x01, 0x80] (incomplete codec varint),
    // followed by a source that would stall if pulled again.
    let pulls = 0
    const stallingSource: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            pulls++
            if (pulls === 1) {
              return Promise.resolve({
                value: new Uint8Array([...header, 0x02, 0x01, 0x80]),
                done: false,
              })
            }
            return new Promise(() => undefined)
          },
          return() {
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }
    const reader = await openCar(stallingSource)
    await expect(() => reader.next()).rejects.toSatisfy(
      (err: unknown) => err instanceof CarError && err.code === 'invalid-cid'
    )
    await reader.close()
    assert.strictEqual(pulls, 1)
  })

  it('rejects overlapping CarReader.next() calls without corrupting the active read', async () => {
    const blocks = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const bytes = Uint8Array.of(n, n + 1, n + 2)
        return { cid: await hashBlock(bytes, RAW_CODEC), bytes }
      })
    )
    const first = blocks[0]
    assert.ok(first)
    const car = encodeCar([first.cid], blocks)

    async function* slowChunks(): AsyncGenerator<Uint8Array> {
      for (let off = 0; off < car.length; off += 10) {
        await Promise.resolve()
        yield car.subarray(off, off + 10)
      }
    }

    const reader = await openCar(slowChunks())
    const p1 = reader.next()
    const p2 = reader.next()

    await expect(p2).rejects.toThrow(/Concurrent CarReader\.next\(\) calls/)
    const b1 = await p1
    assert.strictEqual(b1?.cid.toString(), blocks[0]?.cid.toString())
    const b2 = await reader.next()
    assert.strictEqual(b2?.cid.toString(), blocks[1]?.cid.toString())
    const b3 = await reader.next()
    assert.strictEqual(b3?.cid.toString(), blocks[2]?.cid.toString())
    assert.strictEqual(await reader.next(), undefined)
  })
})
