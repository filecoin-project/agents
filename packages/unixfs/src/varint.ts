/**
 * Strict unsigned and signed 64-bit LEB128 varint encoding and decoding.
 *
 * Every varint is bounds-checked to 64 bits (at most 10 bytes, with the 10th
 * byte `<= 0x01`) and truncated varints always throw, matching Go's
 * `google.golang.org/protobuf/encoding/protowire`.
 *
 * @see https://protobuf.dev/programming-guides/encoding/#varints
 * @see https://pkg.go.dev/google.golang.org/protobuf/encoding/protowire
 * @module
 */

import { UnixFSError } from './errors.ts'

/** Maximum unsigned 64-bit integer (`2^64 - 1`). */
export const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

/** Maximum unsigned 32-bit integer (`2^32 - 1`). */
export const MAX_UINT32 = 0xffff_ffff

/** Minimum signed 64-bit integer (`-2^63`). */
export const MIN_INT64 = -(1n << 63n)

/** Maximum signed 64-bit integer (`2^63 - 1`). */
export const MAX_INT64 = (1n << 63n) - 1n

/**
 * Mutable byte cursor shared with {@link WireReader}.
 *
 * @internal
 */
export interface ByteCursor {
  readonly bytes: Uint8Array
  pos: number
}

/**
 * Validate that a byte offset is a non-negative integer.
 *
 * @internal
 */
export function assertValidOffset(offset: number): void {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('Byte offset must be a non-negative integer')
  }
}

/**
 * Read an unsigned 64-bit LEB128 varint from `cursor` using a 32-bit fast path
 * for 1..4 byte values before falling back to `BigInt`.
 *
 * @internal
 */
export function readVarintCursor(cursor: ByteCursor): bigint {
  const bytes = cursor.bytes
  const len = bytes.length
  let pos = cursor.pos
  if (pos >= len) {
    throw new UnixFSError(
      'truncated',
      'Unexpected end of data while reading varint'
    )
  }
  let b = bytes[pos++] as number
  if (b < 0x80) {
    cursor.pos = pos
    return BigInt(b)
  }
  let lo = b & 0x7f

  if (pos >= len) {
    throw new UnixFSError(
      'truncated',
      'Unexpected end of data while reading varint'
    )
  }
  b = bytes[pos++] as number
  if (b < 0x80) {
    cursor.pos = pos
    return BigInt(lo | (b << 7))
  }
  lo |= (b & 0x7f) << 7

  if (pos >= len) {
    throw new UnixFSError(
      'truncated',
      'Unexpected end of data while reading varint'
    )
  }
  b = bytes[pos++] as number
  if (b < 0x80) {
    cursor.pos = pos
    return BigInt(lo | (b << 14))
  }
  lo |= (b & 0x7f) << 14

  if (pos >= len) {
    throw new UnixFSError(
      'truncated',
      'Unexpected end of data while reading varint'
    )
  }
  b = bytes[pos++] as number
  if (b < 0x80) {
    cursor.pos = pos
    return BigInt(lo | (b << 21))
  }
  lo |= (b & 0x7f) << 21

  let value = BigInt(lo)
  for (let index = 4; index < 10; index++) {
    if (pos >= len) {
      throw new UnixFSError(
        'truncated',
        'Unexpected end of data while reading varint'
      )
    }
    b = bytes[pos++] as number
    if (index === 9 && b > 1) {
      throw new UnixFSError('overflow', 'Varint overflows 64 bits')
    }
    value |= BigInt(b & 0x7f) << BigInt(7 * index)
    if (b < 0x80) {
      cursor.pos = pos
      return value
    }
  }
  throw new UnixFSError('overflow', 'Varint overflows 64 bits')
}

/**
 * Read a minimally-encoded unsigned 64-bit LEB128 varint from `cursor`.
 *
 * @internal
 */
export function readMinimalVarintCursor(cursor: ByteCursor): bigint {
  const start = cursor.pos
  const value = readVarintCursor(cursor)
  if (cursor.pos - start > 1 && cursor.bytes[cursor.pos - 1] === 0) {
    throw new UnixFSError('invalid-cid', 'Varint is not minimally encoded')
  }
  return value
}

/**
 * Decode an unsigned 64-bit LEB128 varint starting at `offset`.
 *
 * Accepts padded varints up to 10 bytes as long as the encoded value fits in
 * 64 bits (the 10th byte must be `0x00` or `0x01`). Rejects varints that
 * exceed 64 bits or terminate past the end of `bytes`.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset.
 * @returns A `[value, nextOffset]` tuple.
 * @throws {RangeError} If `offset` is negative or not an integer.
 * @throws {UnixFSError} `truncated` if the buffer ends before a terminating byte, or `overflow` if the varint exceeds 64 bits.
 */
export function readVarint(
  bytes: Uint8Array,
  offset: number
): [value: bigint, nextOffset: number] {
  assertValidOffset(offset)
  const cursor: ByteCursor = { bytes, pos: offset }
  const value = readVarintCursor(cursor)
  return [value, cursor.pos]
}

/**
 * Decode a minimally-encoded unsigned 64-bit LEB128 varint starting at
 * `offset`, as required by multiformats (CID, multicodec, multihash).
 *
 * Rejects multi-byte varints whose final byte is `0x00`.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset.
 * @returns A `[value, nextOffset]` tuple.
 * @throws {UnixFSError} `truncated`, `overflow`, or `invalid-cid` when non-minimal.
 */
export function readMinimalVarint(
  bytes: Uint8Array,
  offset: number
): [value: bigint, nextOffset: number] {
  assertValidOffset(offset)
  const cursor: ByteCursor = { bytes, pos: offset }
  const value = readMinimalVarintCursor(cursor)
  return [value, cursor.pos]
}

/**
 * Validate and convert a non-negative integer to an unsigned 64-bit `bigint`.
 *
 * @param value - Value to validate.
 * @param label - Field label for error messages.
 * @throws {RangeError} When `value` is negative, not an integer, or exceeds `2^64 - 1`.
 */
export function toUint64(value: bigint | number, label = 'value'): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${label} must be a non-negative safe integer`)
    }
    return BigInt(value)
  }
  if (value < 0n || value > MAX_UINT64) {
    throw new RangeError(`${label} must fit in an unsigned 64-bit integer`)
  }
  return value
}

/**
 * Validate and convert a signed 64-bit integer to its two's-complement
 * unsigned 64-bit representation for protobuf `int64` wire encoding.
 *
 * @param value - Signed 64-bit integer.
 * @param label - Field label for error messages.
 * @throws {RangeError} When `value` is outside `[-2^63, 2^63 - 1]`.
 */
export function signedInt64ToUint64(value: bigint, label = 'int64'): bigint {
  if (value < MIN_INT64 || value > MAX_INT64) {
    throw new RangeError(`${label} must fit in a signed 64-bit integer`)
  }
  return BigInt.asUintN(64, value)
}

/**
 * Reinterpret an unsigned 64-bit wire value as a signed two's-complement
 * 64-bit integer.
 *
 * @param value - Unsigned 64-bit value read from a protobuf varint.
 */
export function uint64ToSignedInt64(value: bigint): bigint {
  return BigInt.asIntN(64, value)
}

/**
 * Byte length of `value` encoded as an unsigned LEB128 varint.
 *
 * @param value - Unsigned integer in `[0, 2^64 - 1]`.
 * @throws {RangeError} When `value` is out of uint64 range.
 */
export function varintLength(value: bigint | number): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('varint must be a non-negative safe integer')
    }
    if (value < 0x80) return 1
    if (value < 0x4000) return 2
    if (value < 0x20_0000) return 3
    if (value < 0x1000_0000) return 4
    if (value < 0x8_0000_0000) return 5
    if (value < 0x400_0000_0000) return 6
    if (value < 0x2_0000_0000_0000) return 7
    return 8
  }
  if (value < 0n || value > MAX_UINT64) {
    throw new RangeError('varint must fit in an unsigned 64-bit integer')
  }
  if (value <= 0xffff_ffffn) {
    const n = Number(value)
    if (n < 0x80) return 1
    if (n < 0x4000) return 2
    if (n < 0x20_0000) return 3
    if (n < 0x1000_0000) return 4
    return 5
  }
  const hi = Number(value >> 35n)
  if (hi === 0) return 5
  if (hi < 0x80) return 6
  if (hi < 0x4000) return 7
  if (hi < 0x20_0000) return 8
  if (hi < 0x1000_0000) return 9
  return 10
}

/**
 * Write a pre-validated unsigned 64-bit value into a pre-sized destination
 * buffer using a 32-bit fast path for values under `2^32`.
 *
 * @internal
 */
export function writeVarintFast(
  target: Uint8Array,
  offset: number,
  value: bigint | number
): number {
  if (typeof value === 'number') {
    if (value < 0x80) {
      target[offset] = value
      return offset + 1
    }
    if (value <= 0xffff_ffff) {
      let n = value
      let pos = offset
      while (n >= 0x80) {
        target[pos++] = (n & 0x7f) | 0x80
        n >>>= 7
      }
      target[pos++] = n
      return pos
    }
    value = BigInt(value)
  } else if (value <= 0xffff_ffffn) {
    let n = Number(value)
    if (n < 0x80) {
      target[offset] = n
      return offset + 1
    }
    let pos = offset
    while (n >= 0x80) {
      target[pos++] = (n & 0x7f) | 0x80
      n >>>= 7
    }
    target[pos++] = n
    return pos
  }
  let v = value
  let pos = offset
  while (v >= 0x80n) {
    target[pos++] = Number(v & 0x7fn) | 0x80
    v >>= 7n
  }
  target[pos++] = Number(v)
  return pos
}

/**
 * Write `value` as an unsigned LEB128 varint into `target` at `offset`.
 *
 * @param target - Destination byte array.
 * @param offset - Starting byte offset.
 * @param value - Unsigned integer in `[0, 2^64 - 1]`.
 * @returns Byte offset immediately after the written varint.
 * @throws {RangeError} When `value` is out of uint64 range or does not fit in `target`.
 */
export function writeVarint(
  target: Uint8Array,
  offset: number,
  value: bigint | number
): number {
  assertValidOffset(offset)
  const len = varintLength(value)
  if (offset + len > target.length) {
    throw new RangeError('Target buffer is too small for varint')
  }
  return writeVarintFast(target, offset, value)
}

/**
 * Encode `value` as a standalone unsigned LEB128 varint byte array.
 *
 * @param value - Unsigned integer in `[0, 2^64 - 1]`.
 */
export function encodeVarint(value: bigint | number): Uint8Array {
  const out = new Uint8Array(varintLength(value))
  writeVarint(out, 0, value)
  return out
}
