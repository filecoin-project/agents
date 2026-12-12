import * as refDagPb from '@ipld/dag-pb'
import { assert, describe, expect, it } from 'vitest'
import {
  canVerifyBlock,
  createCidV1,
  DAG_PB_CODEC,
  decodeCid,
  decodeCidPrefix,
  equalBytes,
  equalCidBytes,
  hashBlock,
  IDENTITY_CODE,
  inlineBlockBytes,
  parseCid,
  RAW_CODEC,
  SHA256_CODE,
  sameCid,
  sha256,
  toCidV1,
  verifyBlock,
} from '../src/cid.ts'
import { dagPbEncodedLength, decodeDagPb, encodeDagPb } from '../src/dag-pb.ts'
import { UnixFSError } from '../src/errors.ts'
import { encodeUnixfs } from '../src/unixfs.ts'

describe('CID codec', () => {
  it('decodes and formats CIDv0 and CIDv1 consistently', async () => {
    const v1Str = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    const v1Parsed = parseCid(v1Str)
    const v1 = decodeCid(v1Parsed.bytes)
    assert.strictEqual(v1.version, 1)
    assert.strictEqual(v1.code, DAG_PB_CODEC)
    assert.strictEqual(v1.multihash.code, SHA256_CODE)
    assert.strictEqual(v1.multihash.size, 32)
    assert.strictEqual(v1.toString(), v1Str)
    assert.strictEqual(equalCidBytes(v1, v1Parsed), true)

    const v0Str = 'QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn'
    const v0Parsed = parseCid(v0Str)
    const v0 = decodeCid(v0Parsed.bytes)
    assert.strictEqual(v0.version, 0)
    assert.strictEqual(v0.code, DAG_PB_CODEC)
    assert.strictEqual(v0.toString(), v0Str)

    // Empty raw leaf CID
    const empty = await hashBlock(new Uint8Array(0), RAW_CODEC)
    assert.strictEqual(
      empty.toString(),
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const rebuilt = createCidV1(RAW_CODEC, empty.multihash.digest)
    assert.strictEqual(rebuilt.toString(), empty.toString())

    // decodeCidPrefix reads CIDv1, CIDv0, and identity CIDs embedded before payload bytes
    const payload = Uint8Array.of(0xde, 0xad, 0xbe, 0xef)
    for (const ref of [
      v1Parsed,
      v0Parsed,
      createCidV1(RAW_CODEC, Uint8Array.of(1, 2, 3), 0x00),
    ]) {
      const combined = new Uint8Array(2 + ref.bytes.length + payload.length)
      combined.set(ref.bytes, 2)
      combined.set(payload, 2 + ref.bytes.length)
      const { cid, nextOffset } = decodeCidPrefix(combined, 2)
      assert.strictEqual(cid.toString(), ref.toString())
      assert.strictEqual(nextOffset, 2 + ref.bytes.length)
      assert.deepEqual(combined.subarray(nextOffset), payload)
    }

    // toCidV1 and sameCid normalize CIDv0 and CIDv1 for the same block
    const v0AsV1 = toCidV1(v0)
    assert.strictEqual(v0AsV1.version, 1)
    assert.strictEqual(
      v0AsV1.toString(),
      'bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354'
    )
    assert.strictEqual(toCidV1(v1), v1)
    assert.strictEqual(sameCid(v0, v0AsV1), true)
    assert.strictEqual(sameCid(v0, v1), false)
  })

  it('verifies sha2-256 and identity blocks and rejects mismatches or unsupported hashes', async () => {
    const small = new TextEncoder().encode('hello block')
    const smallCid = await hashBlock(small, RAW_CODEC)
    assert.strictEqual(canVerifyBlock(smallCid), true)
    assert.strictEqual(inlineBlockBytes(smallCid), undefined)
    await verifyBlock(smallCid, small)
    await expect(() =>
      verifyBlock(smallCid, new Uint8Array([1, 2, 3]))
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    const large = new Uint8Array(2048).fill(0x42)
    const largeCid = await hashBlock(large, RAW_CODEC)
    await verifyBlock(largeCid, large)
    const badLarge = large.slice()
    badLarge[0] = 0x43
    await expect(() => verifyBlock(largeCid, badLarge)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    // Identity CID
    const inlineData = new TextEncoder().encode('inline')
    const idCid = createCidV1(RAW_CODEC, inlineData, IDENTITY_CODE)
    assert.strictEqual(canVerifyBlock(idCid), true)
    assert.strictEqual(
      equalBytes(inlineBlockBytes(idCid) as Uint8Array, inlineData),
      true
    )
    await verifyBlock(idCid, inlineData)
    await expect(() =>
      verifyBlock(idCid, new Uint8Array([0]))
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    // Unsupported multihash (e.g. blake2b-256 = 0xb220)
    const blakeCid = createCidV1(RAW_CODEC, new Uint8Array(32), 0xb220)
    assert.strictEqual(canVerifyBlock(blakeCid), false)
    await expect(() => verifyBlock(blakeCid, small)).rejects.toSatisfy(
      (err: unknown) => err instanceof UnixFSError && err.code === 'unsupported'
    )
  })

  it('rejects malformed and non-minimal CID bytes in decodeCid and encodeDagPb', () => {
    for (const bad of [
      new Uint8Array(0),
      new Uint8Array([0x02, 0x70, 0x12, 0x00]),
      new Uint8Array([0x01, 0x55, 0x12, 0x20, 0x00]), // truncated digest
      new Uint8Array([0x01, 0x55, 0x12, 0x01, 0x00, 0x99]), // trailing byte
      // Non-minimal CID version varint (0x81 0x00 instead of 0x01)
      new Uint8Array([0x81, 0x00, 0x55, 0x12, 0x00]),
      // Non-minimal codec varint (0xd5 0x00 instead of 0x55)
      new Uint8Array([0x01, 0xd5, 0x00, 0x12, 0x00]),
      // Non-minimal multihash code varint
      new Uint8Array([0x01, 0x55, 0x92, 0x00, 0x00]),
      // Non-minimal digest length varint
      new Uint8Array([0x01, 0x55, 0x12, 0x80, 0x00]),
    ]) {
      expect(() => decodeCid(bad)).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-cid'
        )
      )
      expect(() =>
        encodeDagPb({ links: [{ hash: bad, name: 'x', tsize: 1n }] })
      ).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-cid'
        )
      )
    }
  })

  it('computes SHA-256 digests via WebCrypto', async () => {
    assert.strictEqual(
      (await sha256(new Uint8Array(0))).toHex(),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
    assert.strictEqual(
      (await sha256(new TextEncoder().encode('abc'))).toHex(),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })
})

describe('DAG-PB codec', () => {
  it('matches @ipld/dag-pb byte-for-byte including canonical UTF-8 link sorting', () => {
    const cidA = parseCid(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const cidB = parseCid(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    const data = encodeUnixfs({ type: 'directory' })
    // Includes code points above U+FFFF (emoji) vs U+E000..U+FFFF where UTF-8
    // byte order differs from UTF-16 code unit order.
    const names = ['z', '\uFF00', '🚀', 'a', '']

    const ours = encodeDagPb({
      data,
      links: names.map((name, i) => ({
        hash: i % 2 === 0 ? cidA : cidB,
        name,
        tsize: BigInt(i * 100),
      })),
    })
    const ref = refDagPb.encode(
      refDagPb.prepare({
        Data: data,
        Links: names.map((Name, i) => ({
          Hash: (i % 2 === 0 ? cidA : cidB) as never,
          Name,
          Tsize: i * 100,
        })),
      })
    )
    assert.deepEqual(ours, ref)
    assert.strictEqual(
      dagPbEncodedLength({
        data,
        links: names.map((name, i) => ({
          hash: i % 2 === 0 ? cidA : cidB,
          name,
          tsize: BigInt(i * 100),
        })),
      }),
      ours.length
    )

    const decoded = decodeDagPb(ours)
    assert.deepEqual(decoded.data, data)
    // UTF-8 byte order puts U+FF00 (0xEF...) before U+1F680 (0xF0...),
    // opposite of UTF-16 code-unit order (0xD83D < 0xFF00).
    assert.deepEqual(
      decoded.links.map((l) => l.name),
      ['', 'a', 'z', '\uFF00', '🚀']
    )
  })

  it('preserves full uint64 Tsize and leading U+FEFF BOM', () => {
    const cid = parseCid(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const huge = (1n << 62n) + 123n
    const bytes = encodeDagPb({
      data: encodeUnixfs({ type: 'directory' }),
      links: [{ hash: cid, name: '\uFEFFreport.txt', tsize: huge }],
    })
    const decoded = decodeDagPb(bytes)
    assert.strictEqual(decoded.links[0]?.name, '\uFEFFreport.txt')
    assert.strictEqual(decoded.links[0]?.tsize, huge)
  })

  it('rejects malformed DAG-PB structures', () => {
    const cid = parseCid(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const validLink = encodeDagPb({
      links: [{ hash: cid, name: 'a', tsize: 1n }],
    })

    // Duplicate Data
    expect(() =>
      decodeDagPb(new Uint8Array([0x0a, 0x01, 0x00, 0x0a, 0x01, 0x00]))
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-dag-pb'
      )
    )

    // Interleaved Links -> Data -> Links
    const interleaved = new Uint8Array(validLink.length * 2 + 3)
    interleaved.set(validLink, 0)
    interleaved.set([0x0a, 0x01, 0x00], validLink.length)
    interleaved.set(validLink, validLink.length + 3)
    expect(() => decodeDagPb(interleaved)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-dag-pb'
      )
    )

    // PBLink missing Hash
    expect(() =>
      decodeDagPb(new Uint8Array([0x12, 0x03, 0x12, 0x01, 0x61]))
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-dag-pb'
      )
    )

    // Invalid UTF-8 in PBLink Name
    const badUtf8Link = new Uint8Array(2 + 2 + cid.bytes.length + 4)
    let p = 0
    badUtf8Link[p++] = 0x12
    badUtf8Link[p++] = 2 + cid.bytes.length + 4
    badUtf8Link[p++] = 0x0a
    badUtf8Link[p++] = cid.bytes.length
    badUtf8Link.set(cid.bytes, p)
    p += cid.bytes.length
    badUtf8Link[p++] = 0x12
    badUtf8Link[p++] = 0x02
    badUtf8Link[p++] = 0xff
    badUtf8Link[p++] = 0xfe
    expect(() => decodeDagPb(badUtf8Link)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-utf8'
      )
    )
  })

  it('validates link order when sortLinks is false', () => {
    const cid = parseCid(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    // Unsorted links with sortLinks: false must be rejected
    expect(() =>
      encodeDagPb(
        {
          links: [
            { hash: cid, name: 'b', tsize: 1n },
            { hash: cid, name: 'a', tsize: 1n },
          ],
        },
        { sortLinks: false }
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-dag-pb'
      )
    )

    // Pre-sorted and equal unnamed links are accepted in order
    const ok = encodeDagPb(
      {
        links: [
          { hash: cid, name: '', tsize: 1n },
          { hash: cid, name: '', tsize: 2n },
        ],
      },
      { sortLinks: false }
    )
    const decoded = decodeDagPb(ok)
    assert.deepEqual(
      decoded.links.map((l) => l.tsize),
      [1n, 2n]
    )
  })
})
