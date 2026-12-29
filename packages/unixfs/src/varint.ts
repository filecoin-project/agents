/**
 * Strict unsigned and signed 64-bit LEB128 varint encoding and decoding backed
 * by `iso-base/varint`.
 *
 * Every varint is bounds-checked to 64 bits (at most 10 bytes, with the 10th
 * byte `<= 0x01`) and truncated varints always throw, matching Go's
 * `google.golang.org/protobuf/encoding/protowire`.
 *
 * @see https://protobuf.dev/programming-guides/encoding/#varints
 * @see https://pkg.go.dev/google.golang.org/protobuf/encoding/protowire
 * @module
 */

import { decodeBigInt, encodingLength, tryDecode, write } from 'iso-base/varint'
import { UnixFSError } from './errors.ts'

/** Maximum unsigned 64-bit integer (`2^64 - 1`). */
export const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

/** Maximum unsigned 32-bit integer (`2^32 - 1`). */
export const MAX_UINT32 = 0xffff_ffff

/** Minimum signed 64-bit integer (`-2^63`). */
export const MIN_INT64 = -(1n << 63n)

/** Maximum signed 64-bit integer (`2^63 - 1`). */
export const MAX_INT64 = (1n << 63n) - 1n

const UINT64_OPTIONS = { maxBits: 64 } as const
const MINIMAL_UINT64_OPTIONS = { minimal: true, maxBits: 64 } as const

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

/** Map a `RangeError` from `iso-base/varint`'s `decodeBigInt` to a {@link UnixFSError}. */
function mapBigIntDecodeError(
  error: unknown,
  nonMinimalCode: 'invalid-cid' | 'invalid-varint'
): never {
  if (error instanceof RangeError) {
    if (error.message.includes('not minimally encoded')) {
      throw new UnixFSError(nonMinimalCode, error.message, { cause: error })
    }
    if (error.message.includes('overflows')) {
      throw new UnixFSError('overflow', 'Varint overflows 64 bits', {
        cause: error,
      })
    }
    if (error.message.includes('no ending found')) {
      throw new UnixFSError(
        'truncated',
        'Unexpected end of data while reading varint',
        { cause: error }
      )
    }
  }
  throw error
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
  try {
    const [value, size] = decodeBigInt(bytes, offset, UINT64_OPTIONS)
    return [value, offset + size]
  } catch (error) {
    mapBigIntDecodeError(error, 'invalid-varint')
  }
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
  try {
    const [value, size] = decodeBigInt(bytes, offset, MINIMAL_UINT64_OPTIONS)
    return [value, offset + size]
  } catch (error) {
    mapBigIntDecodeError(error, 'invalid-cid')
  }
}

/**
 * Read a minimally-encoded unsigned LEB128 varint up to 8 bytes /
 * `Number.MAX_SAFE_INTEGER` starting at `offset` in `bytes`.
 *
 * Returns `undefined` when `bytes` ends mid-varint (more bytes needed), or
 * `[value, length]` once complete. Used by streaming framing formats such as
 * CARv1.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset (defaults to `0`).
 * @returns A `[value, length]` tuple, or `undefined` if more bytes are needed.
 * @throws {RangeError} If `offset` is negative or not an integer.
 * @throws {UnixFSError} `invalid-varint` on non-minimal encodings, or `overflow` when the value exceeds `Number.MAX_SAFE_INTEGER` or 8 bytes.
 */
export function tryReadSafeVarint(
  bytes: Uint8Array,
  offset = 0
): [value: number, length: number] | undefined {
  try {
    return tryDecode(bytes, offset)
  } catch (error) {
    if (error instanceof RangeError) {
      if (error.message.includes('not minimally encoded')) {
        throw new UnixFSError('invalid-varint', 'Non-minimal varint encoding', {
          cause: error,
        })
      }
      if (error.message.includes('Byte offset')) {
        throw error
      }
      throw new UnixFSError('overflow', error.message, { cause: error })
    }
    throw error
  }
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
 * Validate that `value` is a non-negative safe integer or uint64 `bigint`.
 */
function assertUint64Value(value: bigint | number): void {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('varint must be a non-negative safe integer')
    }
    return
  }
  if (value < 0n || value > MAX_UINT64) {
    throw new RangeError('varint must fit in an unsigned 64-bit integer')
  }
}

/**
 * Byte length of `value` encoded as an unsigned LEB128 varint.
 *
 * @param value - Unsigned integer in `[0, 2^64 - 1]`.
 * @throws {RangeError} When `value` is out of uint64 range.
 */
export function varintLength(value: bigint | number): number {
  assertUint64Value(value)
  return encodingLength(value)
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
  let n: number | undefined
  if (typeof value === 'number') {
    if (value <= 0xffff_ffff) n = value
  } else if (value <= 0xffff_ffffn) {
    n = Number(value)
  }
  if (n !== undefined) {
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
  let v = typeof value === 'number' ? BigInt(value) : value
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
  assertUint64Value(value)
  return write(value, target, offset)
}

/**
 * Encode `value` as a standalone unsigned LEB128 varint byte array.
 *
 * @param value - Unsigned integer in `[0, 2^64 - 1]`.
 */
export function encodeVarint(value: bigint | number): Uint8Array {
  const out = new Uint8Array(varintLength(value))
  write(value, out, 0)
  return out
}
