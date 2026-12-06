/**
 * CARv1 section framing: minimal unsigned varints, section sizing, and
 * zero-copy header/section encoding.
 *
 * Each CARv1 section has the binary layout:
 * `varint(cid.bytes.length + block.length) || cid.bytes || block`
 *
 * @see https://ipld.io/specs/transport/car/carv1/#data
 * @module
 */

import {
  type Block,
  type CidInput,
  toCidBytes,
  varintLength,
  writeVarint,
} from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'

/** Default maximum CARv1 section byte length (8 MiB, matching go-car and `@ipld/car`). */
export const DEFAULT_MAX_SECTION_BYTES = 8 * 1024 * 1024

/** A decoded CARv1 block: its CID and payload bytes. */
export type CarBlock = Block

/** A block accepted by CARv1 encoders and writers. */
export interface CarBlockInput {
  /** Block CID (a `@filecoin-project/unixfs` `Cid`, `multiformats` `CID`, or raw CID bytes). */
  readonly cid: CidInput
  /** Raw block payload bytes. */
  readonly bytes: Uint8Array
}

/**
 * Read a minimal unsigned LEB128 varint (up to 8 bytes / 53-bit safe integer)
 * starting at `offset` in `bytes`.
 *
 * Returns `undefined` when `bytes` ends mid-varint (more bytes needed), or
 * `[value, byteLength]` once complete. Throws {@link CarError} (`invalid-varint`)
 * on non-minimal encodings, values past `Number.MAX_SAFE_INTEGER`, or varints
 * longer than 8 bytes.
 *
 * @param bytes - Input buffer.
 * @param offset - Starting byte offset (defaults to `0`).
 * @throws {CarError} `invalid-varint` on malformed or overflowing varints.
 */
export function readCarVarint(
  bytes: Uint8Array,
  offset = 0
): [value: number, length: number] | undefined {
  const len = bytes.length
  if (offset >= len) return undefined

  const b0 = bytes[offset] as number
  if (b0 < 0x80) return [b0, 1]

  if (offset + 1 >= len) return undefined
  const b1 = bytes[offset + 1] as number
  if (b1 < 0x80) {
    if (b1 === 0) {
      throw new CarError('invalid-varint', 'Non-minimal varint encoding')
    }
    return [(b0 & 0x7f) | (b1 << 7), 2]
  }

  if (offset + 2 >= len) return undefined
  const b2 = bytes[offset + 2] as number
  if (b2 < 0x80) {
    if (b2 === 0) {
      throw new CarError('invalid-varint', 'Non-minimal varint encoding')
    }
    return [(b0 & 0x7f) | ((b1 & 0x7f) << 7) | (b2 << 14), 3]
  }

  if (offset + 3 >= len) return undefined
  const b3 = bytes[offset + 3] as number
  if (b3 < 0x80) {
    if (b3 === 0) {
      throw new CarError('invalid-varint', 'Non-minimal varint encoding')
    }
    return [
      (b0 & 0x7f) | ((b1 & 0x7f) << 7) | ((b2 & 0x7f) << 14) | (b3 << 21),
      4,
    ]
  }

  let value =
    (b0 & 0x7f) | ((b1 & 0x7f) << 7) | ((b2 & 0x7f) << 14) | ((b3 & 0x7f) << 21)
  let mult = 268_435_456 // 2^28
  for (let i = 4; i < 8; i++) {
    if (offset + i >= len) return undefined
    const b = bytes[offset + i] as number
    value += (b & 0x7f) * mult
    if (b < 0x80) {
      if (b === 0) {
        throw new CarError('invalid-varint', 'Non-minimal varint encoding')
      }
      if (!Number.isSafeInteger(value)) {
        throw new CarError(
          'invalid-varint',
          'Varint exceeds safe integer range'
        )
      }
      return [value, i + 1]
    }
    mult *= 128
  }
  throw new CarError('invalid-varint', 'Varint exceeds 8 bytes')
}

/**
 * Compute the exact encoded byte length of one CARv1 block section
 * (`varint(cidLen + blockLength) + cidLen + blockLength`).
 *
 * @param cid - Block CID or raw CID bytes.
 * @param blockLength - Payload length in bytes.
 */
export function carSectionLength(cid: CidInput, blockLength: number): number {
  if (!Number.isInteger(blockLength) || blockLength < 0) {
    throw new RangeError('Block length must be a non-negative integer')
  }
  const cidLen = toCidBytes(cid).length
  const total = cidLen + blockLength
  return varintLength(total) + total
}

/**
 * Encode only the prefix of a CARv1 section (`varint(cidLen + blockLength) || cidBytes`),
 * allowing streaming writers to emit the block payload without copying it.
 *
 * @param cid - Block CID or raw CID bytes.
 * @param blockLength - Payload length in bytes.
 */
export function encodeCarSectionHeader(
  cid: CidInput,
  blockLength: number
): Uint8Array {
  if (!Number.isInteger(blockLength) || blockLength < 0) {
    throw new RangeError('Block length must be a non-negative integer')
  }
  const cidBytes = toCidBytes(cid)
  const total = cidBytes.length + blockLength
  const prefixLen = varintLength(total)
  const out = new Uint8Array(prefixLen + cidBytes.length)
  writeVarint(out, 0, total)
  out.set(cidBytes, prefixLen)
  return out
}

/**
 * Write a complete CARv1 section (`varint || cid || block`) into `target` at
 * `offset`, returning the byte offset immediately after the written section.
 *
 * @param cid - Block CID or raw CID bytes.
 * @param block - Raw block payload bytes.
 * @param target - Destination buffer.
 * @param offset - Starting byte offset in `target`.
 */
export function writeCarSection(
  cid: CidInput,
  block: Uint8Array,
  target: Uint8Array,
  offset: number
): number {
  const cidBytes = toCidBytes(cid)
  const total = cidBytes.length + block.length
  let pos = writeVarint(target, offset, total)
  target.set(cidBytes, pos)
  pos += cidBytes.length
  target.set(block, pos)
  return pos + block.length
}

/**
 * Encode one complete CARv1 block section (`varint || cid || block`) into a
 * single `Uint8Array`.
 *
 * @param cid - Block CID or raw CID bytes.
 * @param block - Raw block payload bytes.
 */
export function encodeCarSection(cid: CidInput, block: Uint8Array): Uint8Array {
  const cidBytes = toCidBytes(cid)
  const total = cidBytes.length + block.length
  const prefixLen = varintLength(total)
  const out = new Uint8Array(prefixLen + total)
  writeVarint(out, 0, total)
  out.set(cidBytes, prefixLen)
  out.set(block, prefixLen + cidBytes.length)
  return out
}
