import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as refDagPb from '@ipld/dag-pb'
import { CID } from 'multiformats/cid'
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
  RAW_CODEC,
  SHA256_CODE,
  sameCid,
  sha256,
  toCidV1,
  verifyBlock,
} from '../src/cid.ts'
import {
  compareLinkNames,
  dagPbEncodedLength,
  decodeDagPb,
  encodeDagPb,
} from '../src/dag-pb.ts'
import { UnixFSError } from '../src/errors.ts'
import { SMALL_SHA256_THRESHOLD, sha256Sync } from '../src/sha256.ts'
import { encodeUnixfs } from '../src/unixfs.ts'

describe('CID codec', () => {
  it('matches multiformats CID for CIDv0 and CIDv1', async () => {
    const v1Ref = CID.parse(
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    )
    const v1 = decodeCid(v1Ref.bytes)
    assert.equal(v1.version, 1)
    assert.equal(v1.code, DAG_PB_CODEC)
    assert.equal(v1.multihash.code, SHA256_CODE)
    assert.equal(v1.multihash.size, 32)
    assert.equal(v1.toString(), v1Ref.toString())
    assert.equal(equalCidBytes(v1, v1Ref), true)

    const v0Ref = CID.parse('QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn')
    const v0 = decodeCid(v0Ref.bytes)
    assert.equal(v0.version, 0)
    assert.equal(v0.code, DAG_PB_CODEC)
    assert.equal(v0.toString(), v0Ref.toString())

    // Empty raw leaf CID
    const empty = await hashBlock(new Uint8Array(0), RAW_CODEC)
    assert.equal(
      empty.toString(),
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const rebuilt = createCidV1(RAW_CODEC, empty.multihash.digest)
    assert.equal(rebuilt.toString(), empty.toString())

    // decodeCidPrefix reads CIDv1, CIDv0, and identity CIDs embedded before payload bytes
    const payload = Uint8Array.of(0xde, 0xad, 0xbe, 0xef)
    for (const ref of [
      v1Ref,
      v0Ref,
      createCidV1(RAW_CODEC, Uint8Array.of(1, 2, 3), 0x00),
    ]) {
      const combined = new Uint8Array(2 + ref.bytes.length + payload.length)
      combined.set(ref.bytes, 2)
      combined.set(payload, 2 + ref.bytes.length)
      const { cid, nextOffset } = decodeCidPrefix(combined, 2)
      assert.equal(cid.toString(), ref.toString())
      assert.equal(nextOffset, 2 + ref.bytes.length)
      assert.deepEqual(combined.subarray(nextOffset), payload)
    }

    // toCidV1 and sameCid normalize CIDv0 and CIDv1 for the same block
    const v0AsV1 = toCidV1(v0)
    assert.equal(v0AsV1.version, 1)
    assert.equal(v0AsV1.toString(), v0Ref.toV1().toString())
    assert.equal(toCidV1(v1), v1)
    assert.equal(sameCid(v0, v0AsV1), true)
    assert.equal(sameCid(v0, v1), false)
  })

  it('verifies sha2-256 and identity blocks and rejects mismatches or unsupported hashes', async () => {
    const small = new TextEncoder().encode('hello block')
    const smallCid = await hashBlock(small, RAW_CODEC)
    assert.equal(canVerifyBlock(smallCid), true)
    assert.equal(inlineBlockBytes(smallCid), undefined)
    await verifyBlock(smallCid, small)
    await assert.rejects(
      () => verifyBlock(smallCid, new Uint8Array([1, 2, 3])),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    // Large block (> SMALL_SHA256_THRESHOLD) uses WebCrypto path
    const large = new Uint8Array(SMALL_SHA256_THRESHOLD + 256).fill(0x42)
    const largeCid = await hashBlock(large, RAW_CODEC)
    await verifyBlock(largeCid, large)
    const badLarge = large.slice()
    badLarge[0] = 0x43
    await assert.rejects(
      () => verifyBlock(largeCid, badLarge),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    // Identity CID
    const inlineData = new TextEncoder().encode('inline')
    const idCid = createCidV1(RAW_CODEC, inlineData, IDENTITY_CODE)
    assert.equal(canVerifyBlock(idCid), true)
    assert.equal(
      equalBytes(inlineBlockBytes(idCid) as Uint8Array, inlineData),
      true
    )
    await verifyBlock(idCid, inlineData)
    await assert.rejects(
      () => verifyBlock(idCid, new Uint8Array([0])),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'block-mismatch'
    )

    // Unsupported multihash (e.g. blake2b-256 = 0xb220)
    const blakeCid = createCidV1(RAW_CODEC, new Uint8Array(32), 0xb220)
    assert.equal(canVerifyBlock(blakeCid), false)
    await assert.rejects(
      () => verifyBlock(blakeCid, small),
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
      assert.throws(
        () => decodeCid(bad),
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-cid'
      )
      assert.throws(
        () => encodeDagPb({ links: [{ hash: bad, name: 'x', tsize: 1n }] }),
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-cid'
      )
    }
  })

  it('matches NIST FIPS 180-4 vectors and WebCrypto across padding and hybrid boundaries', async () => {
    const enc = new TextEncoder()
    const nistVectors: [Uint8Array, string][] = [
      [
        new Uint8Array(0),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      ],
      [
        enc.encode('abc'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      ],
      [
        enc.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      [
        new Uint8Array(1_000_000).fill(0x61), // 1,000,000 × 'a'
        'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
      ],
    ]
    for (const [input, expectedHex] of nistVectors) {
      assert.equal(sha256Sync(input).toHex(), expectedHex)
      assert.equal((await sha256(input)).toHex(), expectedHex)
    }

    // Check every length 0..130 (covering 55/56/63/64/65/119/120/127/128
    // padding boundaries) plus lengths around SMALL_SHA256_THRESHOLD, using
    // non-zero byteOffset subarrays.
    const backing = new Uint8Array(4096 + 13)
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 37 + 11) & 0xff

    const lengths: number[] = []
    for (let len = 0; len <= 130; len++) lengths.push(len)
    lengths.push(
      SMALL_SHA256_THRESHOLD - 1,
      SMALL_SHA256_THRESHOLD,
      SMALL_SHA256_THRESHOLD + 1,
      4096
    )

    for (const len of lengths) {
      const view = backing.subarray(7, 7 + len)
      const expected = new Uint8Array(
        await crypto.subtle.digest('SHA-256', view)
      ).toHex()
      assert.equal(sha256Sync(view).toHex(), expected)
      assert.equal((await sha256(view)).toHex(), expected)
      assert.equal(
        (await hashBlock(view, RAW_CODEC)).multihash.digest.toHex(),
        expected
      )
    }
  })
})

describe('DAG-PB codec', () => {
  it('matches @ipld/dag-pb byte-for-byte including canonical UTF-8 link sorting', () => {
    const cidA = CID.parse(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const cidB = CID.parse(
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
          Hash: i % 2 === 0 ? cidA : cidB,
          Name,
          Tsize: i * 100,
        })),
      })
    )
    assert.deepEqual(ours, ref)
    assert.equal(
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
    assert.equal(compareLinkNames('\uFF00', '🚀') < 0, true)
  })

  it('preserves full uint64 Tsize and leading U+FEFF BOM', () => {
    const cid = CID.parse(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const huge = (1n << 62n) + 123n
    const bytes = encodeDagPb({
      data: encodeUnixfs({ type: 'directory' }),
      links: [{ hash: cid, name: '\uFEFFreport.txt', tsize: huge }],
    })
    const decoded = decodeDagPb(bytes)
    assert.equal(decoded.links[0]?.name, '\uFEFFreport.txt')
    assert.equal(decoded.links[0]?.tsize, huge)
  })

  it('supports data-first field order', () => {
    const cid = CID.parse(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const data = encodeUnixfs({ type: 'directory' })
    const bytes = encodeDagPb(
      { data, links: [{ hash: cid, name: 'a', tsize: 1n }] },
      { fieldOrder: 'data-first' }
    )
    assert.equal(bytes[0], 0x0a)
    const decoded = decodeDagPb(bytes)
    assert.equal(decoded.links.length, 1)
    assert.equal(decoded.links[0]?.name, 'a')
  })

  it('rejects malformed DAG-PB structures', () => {
    const cid = CID.parse(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    const validLink = encodeDagPb({
      links: [{ hash: cid, name: 'a', tsize: 1n }],
    })

    // Duplicate Data
    assert.throws(
      () => decodeDagPb(new Uint8Array([0x0a, 0x01, 0x00, 0x0a, 0x01, 0x00])),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-dag-pb'
    )

    // Interleaved Links -> Data -> Links
    const interleaved = new Uint8Array(validLink.length * 2 + 3)
    interleaved.set(validLink, 0)
    interleaved.set([0x0a, 0x01, 0x00], validLink.length)
    interleaved.set(validLink, validLink.length + 3)
    assert.throws(
      () => decodeDagPb(interleaved),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-dag-pb'
    )

    // PBLink missing Hash
    assert.throws(
      () => decodeDagPb(new Uint8Array([0x12, 0x03, 0x12, 0x01, 0x61])),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-dag-pb'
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
    assert.throws(
      () => decodeDagPb(badUtf8Link),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-utf8'
    )
  })

  it('validates link order when sortLinks is false', () => {
    const cid = CID.parse(
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
    )
    // Unsorted links with sortLinks: false must be rejected
    assert.throws(
      () =>
        encodeDagPb(
          {
            links: [
              { hash: cid, name: 'b', tsize: 1n },
              { hash: cid, name: 'a', tsize: 1n },
            ],
          },
          { sortLinks: false }
        ),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-dag-pb'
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

  it('matches TextEncoder UTF-8 byte ordering in compareLinkNames across BMP, emoji, and lone surrogates', () => {
    const enc = new TextEncoder()
    const samples: (string | undefined)[] = [
      undefined,
      '',
      'a',
      'ab',
      'b',
      '\u007f',
      '\u0080',
      'é',
      '日本語',
      '\ud7ff',
      '\ue000',
      '\ufeff',
      '\ufffd',
      '\uffff',
      '\ud800', // lone high surrogate -> U+FFFD
      '\udc00', // lone low surrogate -> U+FFFD
      '\ud800a', // lone high surrogate followed by ASCII
      '😀', // U+1F600
      '😁', // U+1F601
      '🚀',
    ]
    const cmpUtf8 = (a: string | undefined, b: string | undefined): number => {
      const ba = enc.encode(a ?? '')
      const bb = enc.encode(b ?? '')
      const len = Math.min(ba.length, bb.length)
      for (let i = 0; i < len; i++) {
        const diff = (ba[i] as number) - (bb[i] as number)
        if (diff !== 0) return Math.sign(diff)
      }
      return Math.sign(ba.length - bb.length)
    }
    for (const a of samples) {
      for (const b of samples) {
        assert.equal(
          Math.sign(compareLinkNames(a, b)),
          cmpUtf8(a, b),
          `mismatch for ${JSON.stringify(a)} vs ${JSON.stringify(b)}`
        )
      }
    }
  })
})
