import { UnixFS } from 'ipfs-unixfs'
import { assert, describe, expect, it } from 'vitest'
import { UnixFSError } from '../src/errors.ts'
import {
  computedFileSize,
  decodeUnixfs,
  encodeUnixfs,
  HAMT_HASH_MURMUR3_X64_64,
  isDirectoryType,
  type UnixFSInput,
  type UnixFSType,
  unixfsEncodedLength,
} from '../src/unixfs.ts'
import { encodeVarint } from '../src/varint.ts'

function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(len)
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

describe('UnixFS Data codec', () => {
  it('round-trips every UnixFS node type and matches ipfs-unixfs wire bytes', () => {
    const cases: {
      ours: UnixFSInput
      ref: ConstructorParameters<typeof UnixFS>[0]
    }[] = [
      {
        ours: { type: 'raw', data: new Uint8Array([1, 2, 3]) },
        ref: { type: 'raw', data: new Uint8Array([1, 2, 3]) },
      },
      { ours: { type: 'directory' }, ref: { type: 'directory' } },
      {
        ours: { type: 'file', blockSizes: [10n, 20n] },
        ref: { type: 'file', blockSizes: [10n, 20n] },
      },
      {
        ours: { type: 'file', data: new Uint8Array([9, 8]), blockSizes: [4n] },
        ref: { type: 'file', data: new Uint8Array([9, 8]), blockSizes: [4n] },
      },
      {
        ours: { type: 'symlink', data: new TextEncoder().encode('../target') },
        ref: { type: 'symlink', data: new TextEncoder().encode('../target') },
      },
      {
        ours: { type: 'metadata', data: new Uint8Array([0xca, 0xfe]) },
        ref: { type: 'metadata', data: new Uint8Array([0xca, 0xfe]) },
      },
      {
        ours: {
          type: 'hamt-sharded-directory',
          data: new Uint8Array([0x80, 0x01]),
          hashType: HAMT_HASH_MURMUR3_X64_64,
          fanout: 256n,
        },
        ref: {
          type: 'hamt-sharded-directory',
          data: new Uint8Array([0x80, 0x01]),
          hashType: HAMT_HASH_MURMUR3_X64_64,
          fanout: 256n,
        },
      },
      {
        ours: {
          type: 'file',
          data: new Uint8Array([1]),
          mode: 0o600,
          mtime: { secs: 1_700_000_000n, nsecs: 123_456_789 },
        },
        ref: {
          type: 'file',
          data: new Uint8Array([1]),
          mode: 0o600,
          mtime: { secs: 1_700_000_000n, nsecs: 123_456_789 },
        },
      },
      {
        ours: {
          type: 'directory',
          mode: 0o700,
          mtime: { secs: -86_400n },
        },
        ref: {
          type: 'directory',
          mode: 0o700,
          mtime: { secs: -86_400n },
        },
      },
    ]

    for (const { ours, ref } of cases) {
      const encoded = encodeUnixfs(ours)
      const refEncoded = new UnixFS(ref).marshal()
      assert.deepEqual(encoded, refEncoded)
      assert.strictEqual(encoded.length, unixfsEncodedLength(ours))

      const decoded = decodeUnixfs(encoded)
      assert.strictEqual(decoded.type, ours.type)
      assert.strictEqual(
        isDirectoryType(decoded.type),
        decoded.type === 'directory' ||
          decoded.type === 'hamt-sharded-directory'
      )
      if (ours.hashType !== undefined) {
        assert.strictEqual(decoded.hashType, BigInt(ours.hashType))
      }
      if (ours.fanout !== undefined) {
        assert.strictEqual(decoded.fanout, BigInt(ours.fanout))
      }
      if (ours.mode !== undefined) {
        assert.strictEqual(decoded.mode, ours.mode)
      }
      if (ours.mtime !== undefined) {
        assert.deepEqual(decoded.mtime, ours.mtime)
      }
    }
  })

  it('encodes 3 GiB file sizes identically to the golden protobuf vector', () => {
    const gib = 1n << 30n
    const encoded = encodeUnixfs({
      type: 'file',
      blockSizes: [gib, gib, gib],
    })
    assert.strictEqual(
      encoded.toHex(),
      '080218808080800c208080808004208080808004208080808004'
    )
    const decoded = decodeUnixfs(encoded)
    assert.strictEqual(decoded.fileSize, 3n * gib)
    assert.strictEqual(computedFileSize(decoded), 3n * gib)
    assert.deepEqual(decoded.blockSizes, [gib, gib, gib])
  })

  it('preserves wire fileSize and hashType (issue #508) instead of dropping or recomputing them', () => {
    // Missing filesize field: wire fileSize is undefined, computedFileSize is 5n.
    const noFilesize = new Uint8Array([0x08, 0x02, 0x20, 0x05])
    const d1 = decodeUnixfs(noFilesize)
    assert.strictEqual(d1.fileSize, undefined)
    assert.strictEqual(computedFileSize(d1), 5n)

    // Forged filesize (9) that disagrees with blockSizes ([5n]): wire fileSize is 9n.
    const forged = new Uint8Array([0x08, 0x02, 0x18, 0x09, 0x20, 0x05])
    const d2 = decodeUnixfs(forged)
    assert.strictEqual(d2.fileSize, 9n)
    assert.strictEqual(computedFileSize(d2), 5n)

    // Explicit max uint64 hashType and fanout.
    const max64 = (1n << 64n) - 1n
    const hamtMax = encodeUnixfs({
      type: 'hamt-sharded-directory',
      hashType: max64,
      fanout: max64,
    })
    const d3 = decodeUnixfs(hamtMax)
    assert.strictEqual(d3.hashType, max64)
    assert.strictEqual(d3.fanout, max64)
  })

  it('handles duplicate fields (last value wins), padded varints, packed blocksizes, and unknown fields', () => {
    // hashType written twice: 0x12 then 0x22 -> 0x22n
    const dupHash = new Uint8Array([
      0x08, 0x05, 0x28, 0x12, 0x28, 0x22, 0x30, 0x80, 0x02,
    ])
    assert.strictEqual(decodeUnixfs(dupHash).hashType, 0x22n)

    // filesize written twice: 1 then 9 -> 9n
    const dupSize = concat(
      encodeUnixfs({ type: 'file', blockSizes: [1n] }),
      new Uint8Array([0x18, 0x09])
    )
    assert.strictEqual(decodeUnixfs(dupSize).fileSize, 9n)

    // Padded varint for hashType = 0x22 (2-byte and 10-byte padded)
    const padded = new Uint8Array([
      0x08, 0x05, 0x28, 0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
      0x00,
    ])
    assert.strictEqual(decodeUnixfs(padded).hashType, 0x22n)

    // Packed blocksizes (field 4, wire type 2)
    const packed = new Uint8Array([
      0x08, 0x02, 0x18, 0x06, 0x22, 0x03, 0x01, 0x02, 0x03,
    ])
    assert.deepEqual(decodeUnixfs(packed).blockSizes, [1n, 2n, 3n])

    // Unknown fields with valid wire types 0, 1, 2, 5 are skipped
    const withUnknown = concat(
      new Uint8Array([0x08, 0x01]),
      // field 10 varint = 7
      new Uint8Array([(10 << 3) | 0, 7]),
      // field 11 fixed64 (8 bytes)
      new Uint8Array([(11 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8]),
      // field 12 bytes (2 bytes)
      new Uint8Array([(12 << 3) | 2, 2, 0xaa, 0xbb]),
      // field 13 fixed32 (4 bytes)
      new Uint8Array([(13 << 3) | 5, 1, 2, 3, 4])
    )
    assert.strictEqual(decodeUnixfs(withUnknown).type, 'directory')

    // mtime written twice merges fields per protobuf rules
    const mergedMtime = concat(
      new Uint8Array([0x08, 0x01]),
      new Uint8Array([0x42, 0x02, 0x08, 0x2a]), // secs = 42
      new Uint8Array([0x42, 0x05, 0x15, 0x05, 0x00, 0x00, 0x00]) // nsecs = 5
    )
    assert.deepEqual(decodeUnixfs(mergedMtime).mtime, { secs: 42n, nsecs: 5 })
  })

  it('rejects >64-bit varints and truncated varints (protons-runtime gaps)', () => {
    // hashType = 2^64 + 0x22 (10th byte = 0x02): protons silently truncates to 0x22
    const hashOverflow = new Uint8Array([
      0x08, 0x05, 0x28, 0xa2, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
      0x02,
    ])
    expect(() => decodeUnixfs(hashOverflow)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )

    // Cut-off varint at end of node (`a2 80 80`): protons reads 34
    const cutOff = new Uint8Array([0x08, 0x05, 0x28, 0xa2, 0x80, 0x80])
    expect(() => decodeUnixfs(cutOff)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    )

    // Same on filesize, fanout, blockSizes
    const sizeOverflow = new Uint8Array([
      0x08, 0x02, 0x18, 0x81, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
      0x02,
    ])
    expect(() => decodeUnixfs(sizeOverflow)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )

    const fanoutCut = new Uint8Array([0x08, 0x05, 0x30, 0x80, 0x80])
    expect(() => decodeUnixfs(fanoutCut)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'truncated'
      )
    )

    // mode > uint32
    const modeOverflow = concat(
      new Uint8Array([0x08, 0x02, 0x38]),
      encodeVarint(1n << 32n)
    )
    expect(() => decodeUnixfs(modeOverflow)).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )
  })

  it('rejects wrong wire types on every known field (including hashType)', () => {
    const wrongWireCases: Uint8Array[] = [
      // field 1 (Type) as bytes
      new Uint8Array([0x0a, 0x01, 0x02]),
      // field 2 (Data) as varint
      new Uint8Array([0x08, 0x02, 0x10, 0x01]),
      // field 3 (filesize) as bytes
      new Uint8Array([0x08, 0x02, 0x1a, 0x01, 0x05]),
      // field 4 (blocksizes) as fixed32
      new Uint8Array([0x08, 0x02, 0x25, 1, 2, 3, 4]),
      // field 5 (hashType) as bytes (the gap in varintField)
      new Uint8Array([0x08, 0x05, 0x2a, 0x01, 0x22]),
      // field 5 (hashType) as fixed64
      new Uint8Array([0x08, 0x05, 0x29, 0x22, 0, 0, 0, 0, 0, 0, 0]),
      // field 6 (fanout) as bytes
      new Uint8Array([0x08, 0x05, 0x32, 0x01, 0x08]),
      // field 7 (mode) as bytes
      new Uint8Array([0x08, 0x02, 0x3a, 0x01, 0x01]),
      // field 8 (mtime) as varint
      new Uint8Array([0x08, 0x02, 0x40, 0x01]),
      // mtime.Seconds as bytes
      new Uint8Array([0x08, 0x02, 0x42, 0x03, 0x0a, 0x01, 0x01]),
      // mtime.FractionalNanoseconds as varint instead of fixed32
      new Uint8Array([0x08, 0x02, 0x42, 0x02, 0x10, 0x01]),
    ]

    for (const bad of wrongWireCases) {
      expect(() => decodeUnixfs(bad)).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-wire-type'
        )
      )
    }
  })

  it('enforces UnixTime Seconds requirement and FractionalNanoseconds bounds', () => {
    // Empty mtime message (missing required Seconds)
    expect(() =>
      decodeUnixfs(new Uint8Array([0x08, 0x01, 0x42, 0x00]))
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )
    // mtime with nsecs only, missing Seconds
    expect(() =>
      decodeUnixfs(
        new Uint8Array([0x08, 0x01, 0x42, 0x05, 0x15, 0x01, 0x00, 0x00, 0x00])
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )
    // Wire nsecs = 0 (emitted by ipfs-unixfs) is accepted and normalized to omitted
    const fromIpfsUnixfs = new UnixFS({
      type: 'file',
      data: new Uint8Array([1]),
      mtime: { secs: 5n, nsecs: 0 },
    }).marshal()
    assert.deepEqual(decodeUnixfs(fromIpfsUnixfs).mtime, { secs: 5n })
    // Wire nsecs = 1_000_000_000 is invalid
    expect(() =>
      decodeUnixfs(
        new Uint8Array([
          0x08, 0x01, 0x42, 0x07, 0x08, 0x01, 0x15, 0x00, 0xca, 0x9a, 0x3b,
        ])
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )
    // Encoding nsecs: 0 omits field 2 (matches Go boxo)
    const zeroNsecs = encodeUnixfs({
      type: 'directory',
      mtime: { secs: 100n, nsecs: 0 },
    })
    const omittedNsecs = encodeUnixfs({
      type: 'directory',
      mtime: { secs: 100n },
    })
    assert.deepEqual(zeroNsecs, omittedNsecs)
    assert.deepEqual(decodeUnixfs(zeroNsecs).mtime, { secs: 100n })

    expect(() =>
      encodeUnixfs({
        type: 'directory',
        mtime: { secs: 100n, nsecs: 1_000_000_000 },
      })
    ).toThrow(RangeError)
  })

  it('rejects missing Type, unknown DataType, and invalid encode inputs', () => {
    expect(() => decodeUnixfs(new Uint8Array(0))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )
    expect(() => decodeUnixfs(new Uint8Array([0x08, 0x06]))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )
    for (const badType of ['bogus', 'toString', 'constructor', '__proto__']) {
      expect(() => encodeUnixfs({ type: badType as UnixFSType })).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-unixfs'
        )
      )
      expect(() =>
        unixfsEncodedLength({ type: badType as UnixFSType })
      ).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-unixfs'
        )
      )
    }
  })
})
