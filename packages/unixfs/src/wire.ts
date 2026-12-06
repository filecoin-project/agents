/**
 * Strict protobuf wire primitives: tags, fixed32 values, length-delimited byte
 * slices, strict UTF-8 decoding, and `WireReader` cursor.
 *
 * 64-bit LEB128 varint codecs live in `./varint.ts` and are re-exported here
 * for backwards compatibility.
 *
 * @see https://protobuf.dev/programming-guides/encoding/
 * @see https://pkg.go.dev/google.golang.org/protobuf/encoding/protowire
 * @module
 */

import { UnixFSError } from './errors.ts'
import {
  assertValidOffset,
  type ByteCursor,
  MAX_UINT32,
  readMinimalVarintCursor,
  readVarintCursor,
} from './varint.ts'

export {
  encodeVarint,
  MAX_INT64,
  MAX_UINT32,
  MAX_UINT64,
  MIN_INT64,
  readMinimalVarint,
  readVarint,
  signedInt64ToUint64,
  toUint64,
  uint64ToSignedInt64,
  varintLength,
  writeVarint,
} from './varint.ts'

/** Protobuf wire type constants. */
export const WireType = {
  Varint: 0,
  Fixed64: 1,
  Bytes: 2,
  Fixed32: 5,
} as const

/** Supported protobuf wire type values. */
export type WireTypeValue = (typeof WireType)[keyof typeof WireType]

const textEncoder = new TextEncoder()
const strictTextDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
})

/**
 * Realm-independent check for `Uint8Array` (including Node.js `Buffer` and
 * typed arrays created in iframes or `node:vm` realms).
 *
 * @param value - Value to inspect.
 */
export function isUint8Array(value: unknown): value is Uint8Array {
  if (value instanceof Uint8Array) return true
  return (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  )
}

/**
 * Return `value` as a same-realm `Uint8Array` view without copying bytes.
 *
 * @param value - Local or cross-realm `Uint8Array`.
 */
export function toLocalUint8Array(value: ArrayBufferView): Uint8Array {
  return value instanceof Uint8Array
    ? value
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

/**
 * @internal Mutable cursor over a byte buffer for zero-tuple-allocation
 * decoding inside codecs while enforcing strict 64-bit protobuf rules.
 */
export class WireReader implements ByteCursor {
  readonly bytes: Uint8Array
  pos: number

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes
    this.pos = offset
  }

  /** Read a protobuf tag packed as `(fieldNumber << 3) | wireType` (uint32). */
  readTag(): number {
    const bytes = this.bytes
    const pos = this.pos
    if (pos >= bytes.length) {
      throw new UnixFSError(
        'truncated',
        'Unexpected end of data while reading varint'
      )
    }
    const b0 = bytes[pos] as number
    if (b0 < 0x80) {
      if (b0 < 8) {
        throw new UnixFSError(
          'invalid-tag',
          'Protobuf field number cannot be 0'
        )
      }
      this.pos = pos + 1
      return b0
    }
    const tag = readVarintCursor(this)
    if (tag > 0xffff_ffffn) {
      throw new UnixFSError('invalid-tag', 'Protobuf tag overflows uint32')
    }
    const tagNum = Number(tag)
    if (tagNum >>> 3 === 0) {
      throw new UnixFSError('invalid-tag', 'Protobuf field number cannot be 0')
    }
    return tagNum
  }

  /** Read an unsigned 64-bit LEB128 varint using a 32-bit fast path for 1..4 bytes. */
  readVarint(): bigint {
    return readVarintCursor(this)
  }

  /** Read a minimally-encoded unsigned 64-bit LEB128 varint (multiformats). */
  readMinimalVarint(): bigint {
    return readMinimalVarintCursor(this)
  }

  /** Read a length-delimited byte slice without copying. */
  readBytes(): Uint8Array {
    const bytes = this.bytes
    const len = bytes.length
    let pos = this.pos
    if (pos >= len) {
      throw new UnixFSError(
        'truncated',
        'Unexpected end of data while reading varint'
      )
    }
    let lengthNum: number
    const b0 = bytes[pos] as number
    if (b0 < 0x80) {
      lengthNum = b0
      pos++
    } else {
      const lengthBig = readVarintCursor(this)
      pos = this.pos
      if (lengthBig > BigInt(len - pos)) {
        throw new UnixFSError(
          'truncated',
          'Length-delimited field runs past the end of data'
        )
      }
      lengthNum = Number(lengthBig)
    }
    const end = pos + lengthNum
    if (end > len) {
      throw new UnixFSError(
        'truncated',
        'Length-delimited field runs past the end of data'
      )
    }
    this.pos = end
    return bytes.subarray(pos, end)
  }

  /** Read a little-endian unsigned 32-bit fixed integer. */
  readFixed32(): number {
    const bytes = this.bytes
    const pos = this.pos
    if (pos + 4 > bytes.length) {
      throw new UnixFSError(
        'truncated',
        'Fixed32 field runs past the end of data'
      )
    }
    this.pos = pos + 4
    return (
      ((bytes[pos] as number) |
        ((bytes[pos + 1] as number) << 8) |
        ((bytes[pos + 2] as number) << 16) |
        ((bytes[pos + 3] as number) << 24)) >>>
      0
    )
  }

  /** Skip one field value of `wireType`. */
  skipField(wireType: number): void {
    switch (wireType) {
      case WireType.Varint:
        readVarintCursor(this)
        return
      case WireType.Fixed64:
        if (this.pos + 8 > this.bytes.length) {
          throw new UnixFSError(
            'truncated',
            'Fixed64 field runs past the end of data'
          )
        }
        this.pos += 8
        return
      case WireType.Bytes:
        this.readBytes()
        return
      case WireType.Fixed32:
        if (this.pos + 4 > this.bytes.length) {
          throw new UnixFSError(
            'truncated',
            'Fixed32 field runs past the end of data'
          )
        }
        this.pos += 4
        return
      default:
        throw new UnixFSError(
          'invalid-wire-type',
          `Unsupported protobuf wire type ${wireType}`
        )
    }
  }
}

/**
 * Decode a protobuf field tag starting at `offset`.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset.
 * @returns A `[fieldNumber, wireType, nextOffset]` tuple.
 * @throws {UnixFSError} `truncated`, `overflow`, or `invalid-tag` when the tag overflows uint32 or has field number 0.
 */
export function readTag(
  bytes: Uint8Array,
  offset: number
): [fieldNumber: number, wireType: number, nextOffset: number] {
  assertValidOffset(offset)
  const reader = new WireReader(bytes, offset)
  const tag = reader.readTag()
  return [tag >>> 3, tag & 7, reader.pos]
}

/**
 * Decode a length-delimited byte slice starting at `offset`.
 *
 * Returns a subarray view over `bytes` without copying.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset of the length varint.
 * @returns A `[slice, nextOffset]` tuple.
 * @throws {UnixFSError} `truncated` or `overflow` if the length is invalid or extends past the end of `bytes`.
 */
export function readBytes(
  bytes: Uint8Array,
  offset: number
): [slice: Uint8Array, nextOffset: number] {
  assertValidOffset(offset)
  const reader = new WireReader(bytes, offset)
  const slice = reader.readBytes()
  return [slice, reader.pos]
}

/**
 * Decode a little-endian unsigned 32-bit fixed integer starting at `offset`.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset.
 * @returns A `[value, nextOffset]` tuple.
 * @throws {UnixFSError} `truncated` if fewer than 4 bytes remain.
 */
export function readFixed32(
  bytes: Uint8Array,
  offset: number
): [value: number, nextOffset: number] {
  assertValidOffset(offset)
  const reader = new WireReader(bytes, offset)
  const value = reader.readFixed32()
  return [value, reader.pos]
}

/**
 * Skip a single field value of `wireType` starting at `offset`.
 *
 * Rejects deprecated group wire types (`3`, `4`) and undefined wire types
 * (`6`, `7`), and validates bounds for every skipped field.
 *
 * @param bytes - Input byte buffer.
 * @param offset - Starting byte offset of the field's value.
 * @param wireType - Wire type decoded from the field tag.
 * @returns Byte offset immediately after the skipped value.
 * @throws {UnixFSError} `invalid-wire-type`, `truncated`, or `overflow`.
 */
export function skipField(
  bytes: Uint8Array,
  offset: number,
  wireType: number
): number {
  assertValidOffset(offset)
  const reader = new WireReader(bytes, offset)
  reader.skipField(wireType)
  return reader.pos
}

/**
 * Write a little-endian unsigned 32-bit fixed integer into `target` at `offset`.
 *
 * @param target - Destination byte array.
 * @param offset - Starting byte offset.
 * @param value - Unsigned 32-bit integer.
 * @returns Byte offset immediately after the written value (`offset + 4`).
 * @throws {RangeError} When `value` is not an integer in `[0, 2^32 - 1]`.
 */
export function writeFixed32(
  target: Uint8Array,
  offset: number,
  value: number
): number {
  assertValidOffset(offset)
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError('fixed32 must be an unsigned 32-bit integer')
  }
  if (offset + 4 > target.length) {
    throw new RangeError('Target buffer is too small for fixed32')
  }
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
  target[offset + 2] = (value >>> 16) & 0xff
  target[offset + 3] = (value >>> 24) & 0xff
  return offset + 4
}

/**
 * Encode a UTF-8 string into bytes.
 *
 * @param text - String to encode.
 */
export function encodeUtf8(text: string): Uint8Array {
  return textEncoder.encode(text)
}

/**
 * Decode strict UTF-8 bytes into a string without stripping a leading U+FEFF
 * byte-order mark.
 *
 * @param bytes - UTF-8 bytes to decode.
 * @throws {UnixFSError} `invalid-utf8` if `bytes` is not valid UTF-8.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return strictTextDecoder.decode(bytes)
  } catch (error) {
    throw new UnixFSError('invalid-utf8', 'Invalid UTF-8 byte sequence', {
      cause: error,
    })
  }
}

/**
 * Compute the UTF-8 byte length of `text` without allocating a buffer.
 *
 * @param text - String to measure.
 */
export function utf8ByteLength(text: string): number {
  let len = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      len += 1
    } else if (code < 0x800) {
      len += 2
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      i++
      len += 4
    } else {
      len += 3
    }
  }
  return len
}
