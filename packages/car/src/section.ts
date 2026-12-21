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
  type Cid,
  type CidInput,
  decodeCidPrefix,
  toCidBytes,
  tryReadSafeVarint,
  UnixFSError,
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
 * Validate that a decoded CARv1 section length is non-zero and within
 * `maxSectionBytes`.
 *
 * @param length - Decoded section length varint value.
 * @param maxSectionBytes - Maximum permitted section length in bytes.
 * @throws {CarError} `invalid-section` when `length` is `0`, or `section-too-large` when it exceeds `maxSectionBytes`.
 * @internal
 */
export function assertSectionLength(
  length: number,
  maxSectionBytes: number
): void {
  if (length === 0) {
    throw new CarError('invalid-section', 'CAR section length cannot be 0')
  }
  if (length > maxSectionBytes) {
    throw new CarError(
      'section-too-large',
      `CAR section of length ${length} exceeds maxAllowedSectionSize of ${maxSectionBytes}`
    )
  }
}

/**
 * Decode a CARv1 section's leading CID into a standalone owned buffer so
 * retaining the returned {@link Cid} never pins the section or stream buffer.
 *
 * @param bytes - Section bytes starting at the CID.
 * @throws {CarError} `invalid-cid` if the CID prefix is malformed or truncated.
 * @internal
 */
export function decodeSectionCid(bytes: Uint8Array): {
  cid: Cid
  nextOffset: number
} {
  try {
    return decodeCidPrefix(bytes, 0, { copy: true })
  } catch (error) {
    throw new CarError('invalid-cid', 'Invalid CID in CAR section', {
      cause: error,
    })
  }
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
  try {
    return tryReadSafeVarint(bytes, offset)
  } catch (error) {
    if (error instanceof UnixFSError) {
      throw new CarError('invalid-varint', error.message, { cause: error })
    }
    throw error
  }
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
 * Neither the CID bytes nor the block bytes may overlap the destination
 * range. Writing the prefix can overwrite input bytes before the copy.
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
  const out = new Uint8Array(carSectionLength(cid, block.length))
  writeCarSection(cid, block, out, 0)
  return out
}
