import { assert, describe, expect, it } from 'vitest'
import { UnixFSError } from '../src/errors.ts'
import {
  encodeVarint,
  MAX_INT64,
  MAX_UINT64,
  MIN_INT64,
  readVarint,
  signedInt64ToUint64,
  tryReadSafeVarint,
  uint64ToSignedInt64,
  varintLength,
  writeVarint,
} from '../src/varint.ts'
import {
  decodeUtf8,
  encodeUtf8,
  utf8ByteLength,
  WireReader,
  WireType,
  writeFixed32,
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
      assert.strictEqual(encoded.length, varintLength(value))
      const [decoded, next] = readVarint(encoded, 0)
      assert.strictEqual(decoded, value)
      assert.strictEqual(next, encoded.length)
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
    expect(() => readVarint(overflow10, 0)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )

    // 11-byte varint (10th byte has continuation bit set)
    const overflow11 = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
    ])
    expect(() => readVarint(overflow11, 0)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )
  })

  it('rejects truncated varints', () => {
    for (const bad of [
      new Uint8Array([]),
      new Uint8Array([0x80]),
      new Uint8Array([0xa2, 0x80, 0x80]),
    ]) {
      expect(() => readVarint(bad, 0)).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'truncated'
        )
      )
    }
  })

  it('reads minimal safe-integer varints with tryReadSafeVarint', () => {
    for (const value of [
      0,
      1,
      127,
      128,
      16_383,
      16_384,
      0x0fff_ffff,
      0x1000_0000,
      0xffff_ffff,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const encoded = encodeVarint(value)
      assert.deepEqual(tryReadSafeVarint(encoded), [value, encoded.length])
      const padded = new Uint8Array(3 + encoded.length + 2)
      padded.set(encoded, 3)
      assert.deepEqual(tryReadSafeVarint(padded, 3), [value, encoded.length])
    }

    // Incomplete varints return undefined so streaming callers can buffer more bytes
    for (const incomplete of [
      new Uint8Array([]),
      new Uint8Array([0x80]),
      new Uint8Array([0x80, 0x80]),
      new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]),
    ]) {
      assert.strictEqual(tryReadSafeVarint(incomplete), undefined)
    }
    assert.strictEqual(tryReadSafeVarint(new Uint8Array([0x01]), 1), undefined)

    // Non-minimal encodings throw invalid-varint
    for (const nonMinimal of [
      new Uint8Array([0x80, 0x00]),
      new Uint8Array([0x81, 0x00]),
      new Uint8Array([0x80, 0x80, 0x00]),
      new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]),
    ]) {
      expect(() => tryReadSafeVarint(nonMinimal)).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-varint'
        )
      )
    }

    // MAX_SAFE_INTEGER + 1 (2^53) and >8-byte varints throw overflow
    expect(() =>
      tryReadSafeVarint(encodeVarint(BigInt(Number.MAX_SAFE_INTEGER) + 1n))
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )
    expect(() =>
      tryReadSafeVarint(
        new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )
    expect(() =>
      tryReadSafeVarint(
        new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )

    expect(() => tryReadSafeVarint(new Uint8Array([1]), -1)).toThrow(RangeError)
    expect(() => tryReadSafeVarint(new Uint8Array([1]), 0.5)).toThrow(
      RangeError
    )
  })

  it('validates tags, lengths, fixed32, and skipField via WireReader', () => {
    expect(() => new WireReader(new Uint8Array([0x00])).readTag()).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-tag'
      )
    )
    expect(() => new WireReader(encodeVarint(1n << 32n)).readTag()).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-tag'
      )
    )
    expect(() =>
      new WireReader(new Uint8Array([0x05, 1, 2])).readBytes()
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    )

    const f32 = new Uint8Array(4)
    writeFixed32(f32, 0, 0xdead_beef)
    const f32Reader = new WireReader(f32)
    assert.strictEqual(f32Reader.readFixed32(), 0xdead_beef)
    assert.strictEqual(f32Reader.pos, 4)
    expect(() =>
      new WireReader(new Uint8Array([1, 2, 3])).readFixed32()
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    )

    const skipReader = new WireReader(new Uint8Array(8))
    skipReader.skipField(WireType.Fixed64)
    assert.strictEqual(skipReader.pos, 8)
    expect(() =>
      new WireReader(new Uint8Array(7)).skipField(WireType.Fixed64)
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    )
    for (const badWire of [3, 4, 6, 7]) {
      expect(() =>
        new WireReader(new Uint8Array(16)).skipField(badWire)
      ).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-wire-type'
        )
      )
    }
  })

  it('round-trips signed 64-bit integers', () => {
    for (const v of [0n, 1n, -1n, -42n, MIN_INT64, MAX_INT64]) {
      assert.strictEqual(uint64ToSignedInt64(signedInt64ToUint64(v)), v)
    }
    expect(() => signedInt64ToUint64(MIN_INT64 - 1n)).toThrow(RangeError)
    expect(() => signedInt64ToUint64(MAX_INT64 + 1n)).toThrow(RangeError)
  })

  it('decodes strict UTF-8 without stripping a leading BOM', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61])
    assert.strictEqual(decodeUtf8(bom), '\uFEFFa')
    expect(() => decodeUtf8(new Uint8Array([0xff, 0xfe]))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-utf8'
      )
    )
    for (const s of ['', 'ascii', 'café', '日本語', '🚀🎉', '\uFEFFa']) {
      assert.strictEqual(utf8ByteLength(s), encodeUtf8(s).length)
    }
  })

  it('rejects negative or non-integer offsets and undersized write targets', () => {
    expect(() => readVarint(new Uint8Array([1]), -1)).toThrow(RangeError)
    expect(() => readVarint(new Uint8Array([1]), 0.5)).toThrow(RangeError)

    const small = new Uint8Array([0xaa])
    expect(() => writeVarint(small, 0, 128)).toThrow(RangeError)
    assert.strictEqual(small[0], 0xaa)
    expect(() => writeVarint(small, -1, 1)).toThrow(RangeError)

    const smallF32 = new Uint8Array([0xaa, 0xbb, 0xcc])
    expect(() => writeFixed32(smallF32, 0, 1)).toThrow(RangeError)
    assert.deepEqual(smallF32, new Uint8Array([0xaa, 0xbb, 0xcc]))
    expect(() => writeFixed32(new Uint8Array(4), -1, 1)).toThrow(RangeError)
  })
})
