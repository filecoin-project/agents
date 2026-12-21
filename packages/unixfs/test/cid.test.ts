import { assert, describe, expect, it } from 'vitest'
import {
  createCidV0,
  createCidV1,
  DAG_PB_CODEC,
  decodeCid,
  decodeCidPrefix,
  equalCidBytes,
  formatCid,
  IDENTITY_CODE,
  parseCid,
  RAW_CODEC,
  SHA256_CODE,
  sameCid,
  toCidV0,
  toCidV1,
} from '../src/cid.ts'
import { UnixFSError } from '../src/errors.ts'
import {
  decodeBase32,
  decodeBase36,
  decodeBase58,
  decodeMultibase,
  encodeBase32,
  encodeBase36,
  encodeBase58,
  encodeMultibase,
} from '../src/multibase.ts'

describe('multibase codecs', () => {
  it('matches RFC 4648 test vectors for unpadded lowercase base32', () => {
    const enc = new TextEncoder()
    const vectors: [string, string][] = [
      ['', ''],
      ['f', 'my'],
      ['fo', 'mzxq'],
      ['foo', 'mzxw6'],
      ['foob', 'mzxw6yq'],
      ['fooba', 'mzxw6ytb'],
      ['foobar', 'mzxw6ytboi'],
    ]
    for (const [plain, encoded] of vectors) {
      const bytes = enc.encode(plain)
      assert.strictEqual(encodeBase32(bytes), encoded)
      assert.deepEqual(decodeBase32(encoded), bytes)
      assert.strictEqual(encodeMultibase(bytes, 'base32'), `b${encoded}`)
      assert.deepEqual(decodeMultibase(`b${encoded}`), {
        base: 'base32',
        bytes,
      })
    }
  })

  it('round-trips base32, base36, and base58btc across lengths and leading zeros', () => {
    const samples: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([0, 0, 0]),
      new Uint8Array([0, 1]),
      new Uint8Array([0, 0, 0xff, 0x00, 0x7f]),
      new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    ]
    for (let len = 1; len <= 40; len++) {
      const buf = new Uint8Array(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 53 + len * 17) & 0xff
      samples.push(buf)
    }

    for (const sample of samples) {
      assert.deepEqual(decodeBase32(encodeBase32(sample)), sample)
      assert.deepEqual(decodeBase36(encodeBase36(sample)), sample)
      assert.deepEqual(decodeBase58(encodeBase58(sample)), sample)

      for (const base of ['base32', 'base36', 'base58btc'] as const) {
        const mb = encodeMultibase(sample, base)
        const decoded = decodeMultibase(mb)
        assert.strictEqual(decoded.base, base)
        assert.deepEqual(decoded.bytes, sample)
      }
    }

    // Leading zero bytes map 1:1 to leader characters ('0' for base36, '1' for base58btc).
    assert.strictEqual(encodeBase36(new Uint8Array([0, 0, 1])), '001')
    assert.strictEqual(encodeBase58(new Uint8Array([0, 0, 1])), '112')
    assert.deepEqual(decodeBase36('001'), new Uint8Array([0, 0, 1]))
    assert.deepEqual(decodeBase58('112'), new Uint8Array([0, 0, 1]))
  })

  it('rejects invalid and non-canonical base32, base36, base58btc, and multibase strings', () => {
    const expectInvalidMultibase = (fn: () => unknown) => {
      expect(fn).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-multibase'
        )
      )
    }

    // Invalid base32: padding, uppercase, bad chars, bad lengths (mod 8 in 1,3,6), non-zero pad bits
    for (const bad of [
      'a',
      'aaa',
      'aaaaaa',
      'ab', // non-zero 2 trailing pad bits
      'af', // non-zero 2 trailing pad bits
      'my======',
      'MY',
      'mzxw6ytbo1', // '1' is not in base32
      'mzxw6ytbo8', // '8' is not in base32
      'mzxw6 ',
      'héllo',
    ]) {
      expectInvalidMultibase(() => decodeBase32(bad))
    }

    // Invalid base36: uppercase, punctuation, spaces, non-ASCII
    for (const bad of ['A', 'abcZ', 'abc-123', ' 01', '01 ', 'é']) {
      expectInvalidMultibase(() => decodeBase36(bad))
    }

    // Invalid base58btc: 0, O, I, l, spaces, non-ASCII
    for (const bad of ['0', 'O', 'I', 'l', 'Qm 123', 'Qm\u00e9']) {
      expectInvalidMultibase(() => decodeBase58(bad))
    }

    // Invalid multibase: empty or unsupported prefix
    for (const bad of ['', 'B', 'K', 'f01', 'uAA', 'mAA', 'Q']) {
      expectInvalidMultibase(() => decodeMultibase(bad))
    }
  })
})

describe('parseCid, formatCid, createCidV0, and toCidV0', () => {
  const V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
  const V0_AS_V1_B32 =
    'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34'
  const V0_AS_V1_B58 = 'zdj7Wg2Qkk4mYgAkVU1kppfQ2sMGz5zPwERVpeWmxCQLDxVoC'
  const V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
  const IDENTITY_HELLO = 'bafkqablimvwgy3y'
  const PIECE_V2 =
    'bafkzcibf66qywaqt24rdbkxyurs2flo3niqrimsa2lffg4kskaawgzf4u26pfkpl2iua'

  it('parses CIDv0 and CIDv1 across base32, base36, and base58btc', () => {
    const v0 = parseCid(V0)
    assert.strictEqual(v0.version, 0)
    assert.strictEqual(v0.code, DAG_PB_CODEC)
    assert.strictEqual(v0.multihash.code, SHA256_CODE)
    assert.strictEqual(v0.toString(), V0)
    assert.strictEqual(formatCid(v0), V0)
    assert.strictEqual(formatCid(v0, 'base58btc'), V0)

    const v1FromB32 = parseCid(V0_AS_V1_B32)
    const v1FromB58 = parseCid(V0_AS_V1_B58)
    const v1B36Str = formatCid(v1FromB32, 'base36')
    assert.ok(v1B36Str.startsWith('k'))
    const v1FromB36 = parseCid(v1B36Str)

    assert.strictEqual(v1FromB32.toString(), V0_AS_V1_B32)
    assert.strictEqual(v1FromB58.toString(), V0_AS_V1_B32)
    assert.strictEqual(v1FromB36.toString(), V0_AS_V1_B32)
    assert.strictEqual(formatCid(v1FromB32, 'base58btc'), V0_AS_V1_B58)
    assert.strictEqual(equalCidBytes(v1FromB32, v1FromB58), true)
    assert.strictEqual(equalCidBytes(v1FromB32, v1FromB36), true)
    assert.strictEqual(sameCid(v0, v1FromB32), true)

    // Round-trip v0 <-> v1
    assert.strictEqual(toCidV1(v0).toString(), V0_AS_V1_B32)
    assert.strictEqual(toCidV0(v1FromB32).toString(), V0)
    assert.strictEqual(toCidV0(v0), v0)
    assert.strictEqual(createCidV0(v0.multihash.digest).toString(), V0)

    // Short identity CID and PieceCID v2
    const idCid = parseCid(IDENTITY_HELLO)
    assert.strictEqual(idCid.version, 1)
    assert.strictEqual(idCid.code, RAW_CODEC)
    assert.strictEqual(idCid.multihash.code, IDENTITY_CODE)
    assert.strictEqual(
      new TextDecoder().decode(idCid.multihash.digest),
      'hello'
    )
    assert.strictEqual(idCid.toString(), IDENTITY_HELLO)

    const piece = parseCid(PIECE_V2)
    assert.strictEqual(piece.version, 1)
    assert.strictEqual(piece.code, RAW_CODEC)
    assert.strictEqual(piece.multihash.code, 0x1011)
    assert.strictEqual(piece.toString(), PIECE_V2)
  })

  it('exposes the non-enumerable IPLD link marker without polluting keys', () => {
    const cid = parseCid(V1)
    assert.strictEqual(
      (cid as unknown as Record<string, unknown>)['/'],
      cid.bytes
    )
    assert.ok(!Object.keys(cid).includes('/'))
    assert.strictEqual(decodeCid(cid.bytes).toString(), V1)
  })

  it('rejects invalid CID strings, prefixed CIDv0, unprefixed CIDv1, and invalid v0 conversions', () => {
    const expectInvalidCid = (fn: () => unknown) => {
      expect(fn).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-cid'
        )
      )
    }

    const v0 = parseCid(V0)
    const v1 = parseCid(V1)

    for (const bad of [
      '',
      'nope',
      V1.toUpperCase(), // uppercase B prefix
      formatCid(v1, 'base36').toUpperCase(), // uppercase K prefix
      `z${V0}`, // CIDv0 with base58btc multibase prefix
      `b${encodeBase32(v0.bytes)}`, // CIDv0 with base32 multibase prefix
      `k${encodeBase36(v0.bytes)}`, // CIDv0 with base36 multibase prefix
      `b${encodeBase32(v1.bytes)}====`, // padded base32
      'b', // empty payload
      'k',
      'z',
      'Qm', // truncated CIDv0
      `${V0}a`, // extra char in CIDv0
      // Non-canonical base32 (flipped trailing pad bit on last character)
      `${V1.slice(0, -1)}j`,
    ]) {
      expectInvalidCid(() => parseCid(bad))
    }

    // CIDv1 raw bytes starting with 'Q' in base58btc must still be rejected without a 'z' prefix.
    // Find a valid CIDv1 whose base58btc encoding starts with 'Q'.
    const digest = new Uint8Array(32)
    let unprefixedQ: string | undefined
    for (let i = 0; i < 256; i++) {
      digest[0] = i
      const candidate = createCidV1(RAW_CODEC, digest)
      const b58 = encodeBase58(candidate.bytes)
      if (b58.startsWith('Q')) {
        unprefixedQ = b58
        break
      }
    }
    if (unprefixedQ !== undefined) {
      expectInvalidCid(() => parseCid(unprefixedQ))
    }

    // Invalid formatCid for CIDv0
    expectInvalidCid(() => formatCid(v0, 'base32'))
    expectInvalidCid(() => formatCid(v0, 'base36'))

    // Invalid createCidV0 / toCidV0
    expectInvalidCid(() => createCidV0(new Uint8Array(31)))
    expectInvalidCid(() =>
      toCidV0(createCidV1(RAW_CODEC, new Uint8Array(32), SHA256_CODE))
    )
    expectInvalidCid(() =>
      toCidV0(createCidV1(DAG_PB_CODEC, new Uint8Array(4), IDENTITY_CODE))
    )
  })

  it('copies CID bytes into an owned buffer when decodeCidPrefix copy is true', () => {
    const digest = new Uint8Array(32).fill(0xab)
    const cids = [
      // 36-byte CIDv1 fast path
      createCidV1(RAW_CODEC, digest),
      // 34-byte CIDv0 fast path
      createCidV0(digest),
      // General varint path (multi-byte codec >= 0x80)
      createCidV1(0x0129, digest),
    ]

    for (const expected of cids) {
      const container = new Uint8Array(128)
      const offset = 7
      container.set(expected.bytes, offset)

      const view = decodeCidPrefix(container, offset)
      expect(view.nextOffset).toBe(offset + expected.bytes.length)
      expect(view.cid.bytes.buffer).toBe(container.buffer)

      const owned = decodeCidPrefix(container, offset, { copy: true })
      expect(owned.nextOffset).toBe(offset + expected.bytes.length)
      expect(owned.cid.bytes.buffer).not.toBe(container.buffer)
      expect(owned.cid.bytes.byteLength).toBe(expected.bytes.length)
      expect(owned.cid.bytes.buffer.byteLength).toBe(expected.bytes.length)
      expect(owned.cid.multihash.bytes.buffer).toBe(owned.cid.bytes.buffer)
      expect(owned.cid.multihash.digest.buffer).toBe(owned.cid.bytes.buffer)

      // Mutating the original buffer must not alter the owned CID.
      container.fill(0)
      expect(owned.cid.toString()).toBe(expected.toString())
      expect(owned.cid.bytes).toEqual(expected.bytes)
      expect(owned.cid.multihash.digest).toEqual(digest)
    }
  })
})
