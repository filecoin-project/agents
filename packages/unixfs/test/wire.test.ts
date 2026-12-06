import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { UnixFSError } from '../src/errors.ts'
import {
  decodeUtf8,
  encodeUtf8,
  encodeVarint,
  MAX_INT64,
  MAX_UINT64,
  MIN_INT64,
  readBytes,
  readFixed32,
  readTag,
  readVarint,
  signedInt64ToUint64,
  skipField,
  uint64ToSignedInt64,
  utf8ByteLength,
  varintLength,
  WireType,
  writeFixed32,
  writeVarint,
} from '../src/wire.ts'

describe('wire primitives', () => {
  it('round-trips unsigned 64-bit varints across boundary values', () => {
    const values = [
      0n,
      1n,
      0x22n,
      127n,
      128n,
      16_383n,
      16_384n,
      (1n << 31n) - 1n,
      1n << 31n,
      3n * (1n << 30n),
      (1n << 32n) - 1n,
      1n << 32n,
      BigInt(Number.MAX_SAFE_INTEGER),
      1n << 63n,
      MAX_UINT64,
    ]
    for (const value of values) {
      const encoded = encodeVarint(value)
      assert.equal(encoded.length, varintLength(value))
      const [decoded, next] = readVarint(encoded, 0)
      assert.equal(decoded, value)
      assert.equal(next, encoded.length)
    }
  })

  it('accepts padded varints up to 10 bytes within 64 bits', () => {
    // 0x22 padded to 2 bytes and to 10 bytes (10th byte is 0x00)
    const pad2 = new Uint8Array([0xa2, 0x00])
    assert.deepEqual(readVarint(pad2, 0), [0x22n, 2])

    const pad10 = new Uint8Array([
      0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00,
    ])
    assert.deepEqual(readVarint(pad10, 0), [0x22n, 10])

    // 2^63 + 0x22 (10th byte is 0x01)
    const highBit = new Uint8Array([
      0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
    ])
    assert.deepEqual(readVarint(highBit, 0), [(1n << 63n) + 0x22n, 10])
  })

  it('rejects varints that overflow 64 bits', () => {
    // 2^64 + 0x22: 10th byte is 0x02
    const overflow10 = new Uint8Array([
      0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02,
    ])
    assert.throws(
      () => readVarint(overflow10, 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
    )

    // 11-byte varint (10th byte has continuation bit set)
    const overflow11 = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
    ])
    assert.throws(
      () => readVarint(overflow11, 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
    )
  })

  it('rejects truncated varints', () => {
    for (const bad of [
      new Uint8Array([]),
      new Uint8Array([0x80]),
      new Uint8Array([0xa2, 0x80, 0x80]),
    ]) {
      assert.throws(
        () => readVarint(bad, 0),
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    }
  })

  it('validates tags, lengths, fixed32, and skipField', () => {
    assert.throws(
      () => readTag(new Uint8Array([0x00]), 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'invalid-tag'
    )
    assert.throws(
      () => readTag(encodeVarint(1n << 32n), 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'invalid-tag'
    )
    assert.throws(
      () => readBytes(new Uint8Array([0x05, 1, 2]), 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
    )

    const f32 = new Uint8Array(4)
    writeFixed32(f32, 0, 0xdead_beef)
    assert.deepEqual(readFixed32(f32, 0), [0xdead_beef, 4])
    assert.throws(
      () => readFixed32(new Uint8Array([1, 2, 3]), 0),
      (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
    )

    assert.equal(skipField(new Uint8Array(8), 0, WireType.Fixed64), 8)
    assert.throws(
      () => skipField(new Uint8Array(7), 0, WireType.Fixed64),
      (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
    )
    for (const badWire of [3, 4, 6, 7]) {
      assert.throws(
        () => skipField(new Uint8Array(16), 0, badWire),
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-wire-type'
      )
    }
  })

  it('round-trips signed 64-bit integers', () => {
    for (const v of [0n, 1n, -1n, -42n, MIN_INT64, MAX_INT64]) {
      assert.equal(uint64ToSignedInt64(signedInt64ToUint64(v)), v)
    }
    assert.throws(() => signedInt64ToUint64(MIN_INT64 - 1n), RangeError)
    assert.throws(() => signedInt64ToUint64(MAX_INT64 + 1n), RangeError)
  })

  it('decodes strict UTF-8 without stripping a leading BOM', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61])
    assert.equal(decodeUtf8(bom), '\uFEFFa')
    assert.throws(
      () => decodeUtf8(new Uint8Array([0xff, 0xfe])),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-utf8'
    )
    for (const s of ['', 'ascii', 'café', '日本語', '🚀🎉', '\uFEFFa']) {
      assert.equal(utf8ByteLength(s), encodeUtf8(s).length)
    }
  })

  it('rejects negative or non-integer offsets and undersized write targets', () => {
    assert.throws(() => readVarint(new Uint8Array([1]), -1), RangeError)
    assert.throws(() => readVarint(new Uint8Array([1]), 0.5), RangeError)
    assert.throws(() => readFixed32(new Uint8Array([1, 2, 3]), -1), RangeError)
    assert.throws(
      () => skipField(new Uint8Array(8), -1, WireType.Fixed64),
      RangeError
    )

    const small = new Uint8Array([0xaa])
    assert.throws(() => writeVarint(small, 0, 128), RangeError)
    assert.equal(small[0], 0xaa)
    assert.throws(() => writeVarint(small, -1, 1), RangeError)

    const smallF32 = new Uint8Array([0xaa, 0xbb, 0xcc])
    assert.throws(() => writeFixed32(smallF32, 0, 1), RangeError)
    assert.deepEqual(smallF32, new Uint8Array([0xaa, 0xbb, 0xcc]))
    assert.throws(() => writeFixed32(new Uint8Array(4), -1, 1), RangeError)
  })
})
