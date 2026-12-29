/**
 * Strict protobuf wire primitives backed by `iso-protobuf` and `iso-base`:
 * `WireReader` cursor, `fixed32` encoding, strict UTF-8 helpers, and
 * realm-safe `Uint8Array` helpers.
 *
 * @see https://protobuf.dev/programming-guides/encoding/
 * @see https://pkg.go.dev/google.golang.org/protobuf/encoding/protowire
 * @module
 */

import { utf8, utf8Strict } from 'iso-base/utf8'
import { isUint8Array, u8 } from 'iso-base/utils'
import { ProtobufError, ProtoReader } from 'iso-protobuf'
import { UnixFSError } from './errors.ts'
import { assertValidOffset, MAX_UINT32, readMinimalVarint } from './varint.ts'

export { isUint8Array }

/** Protobuf wire type constants. */
export const WireType = {
  Varint: 0,
  Fixed64: 1,
  Bytes: 2,
  Fixed32: 5,
} as const

/** Supported protobuf wire type values. */
export type WireTypeValue = (typeof WireType)[keyof typeof WireType]

/**
 * Return `value` as a same-realm `Uint8Array` view without copying bytes.
 *
 * @param value - Local or cross-realm `Uint8Array`.
 */
export function toLocalUint8Array(value: ArrayBufferView): Uint8Array {
  return u8(value as Uint8Array)
}

const PROTO_READER_DEFAULT_MAX_BYTES = 16 * 1024 * 1024

const PROTO_READER_OPTIONS = {
  allowGroups: false,
  maxBytes: Number.POSITIVE_INFINITY,
  maxFields: Number.POSITIVE_INFINITY,
  maxRepeatedLength: Number.POSITIVE_INFINITY,
} as const

/**
 * Create a strict {@link ProtoReader} configured for UnixFS / DAG-PB decoding
 * (groups disabled, strict UTF-8 without BOM strip, unbounded message length).
 *
 * @internal
 */
export function createProtoReader(bytes: Uint8Array, offset = 0): ProtoReader {
  if (
    offset === 0 &&
    bytes.constructor === Uint8Array &&
    bytes.length <= PROTO_READER_DEFAULT_MAX_BYTES
  ) {
    const reader = new ProtoReader(bytes)
    reader.allowGroups = false
    reader.maxFields = Number.POSITIVE_INFINITY
    reader.maxRepeatedLength = Number.POSITIVE_INFINITY
    return reader
  }
  if (offset === 0) {
    return new ProtoReader(bytes, PROTO_READER_OPTIONS)
  }
  return new ProtoReader(bytes, {
    ...PROTO_READER_OPTIONS,
    offset,
  })
}

/**
 * Convert an `iso-protobuf` {@link ProtobufError} into a {@link UnixFSError}
 * preserving machine-readable error codes.
 *
 * @internal
 */
export function mapProtobufError(error: unknown): never {
  if (error instanceof ProtobufError) {
    switch (error.code) {
      case 'truncated':
      case 'max-bytes':
        throw new UnixFSError('truncated', error.message, { cause: error })
      case 'varint-overflow':
        throw new UnixFSError('overflow', error.message, { cause: error })
      case 'invalid-tag':
        throw new UnixFSError('invalid-tag', error.message, { cause: error })
      case 'invalid-wire-type':
        throw new UnixFSError('invalid-wire-type', error.message, {
          cause: error,
        })
      case 'invalid-utf8':
        throw new UnixFSError('invalid-utf8', error.message, { cause: error })
      default:
        throw new UnixFSError('invalid-input', error.message, { cause: error })
    }
  }
  throw error
}

/**
 * Mutable cursor over a byte buffer for zero-tuple-allocation decoding inside
 * codecs while enforcing strict 64-bit protobuf rules via `iso-protobuf`.
 *
 * @internal
 */
export class WireReader {
  readonly #reader: ProtoReader

  constructor(bytes: Uint8Array, offset = 0) {
    this.#reader = createProtoReader(bytes, offset)
  }

  /** Underlying byte buffer. */
  get bytes(): Uint8Array {
    return this.#reader.buf
  }

  /** Current byte position in {@link bytes}. */
  get pos(): number {
    return this.#reader.pos
  }

  set pos(value: number) {
    this.#reader.pos = value
  }

  /** Read a protobuf tag packed as `(fieldNumber << 3) | wireType` (uint32). */
  readTag(): number {
    try {
      return this.#reader.readTag()
    } catch (error) {
      mapProtobufError(error)
    }
  }

  /** Read an unsigned 64-bit LEB128 varint using split 32-bit math. */
  readVarint(): bigint {
    try {
      return this.#reader.uint64()
    } catch (error) {
      mapProtobufError(error)
    }
  }

  /** Read a minimally-encoded unsigned 64-bit LEB128 varint (multiformats). */
  readMinimalVarint(): bigint {
    const [value, nextOffset] = readMinimalVarint(
      this.#reader.buf,
      this.#reader.pos
    )
    this.#reader.pos = nextOffset
    return value
  }

  /** Read a length-delimited byte slice without copying. */
  readBytes(): Uint8Array {
    try {
      return this.#reader.bytes()
    } catch (error) {
      mapProtobufError(error)
    }
  }

  /** Read a little-endian unsigned 32-bit fixed integer. */
  readFixed32(): number {
    try {
      return this.#reader.fixed32()
    } catch (error) {
      mapProtobufError(error)
    }
  }

  /** Skip one field value of `wireType`. */
  skipField(wireType: number): void {
    try {
      this.#reader.skip(wireType)
    } catch (error) {
      mapProtobufError(error)
    }
  }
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
 * Encode a UTF-8 string into bytes, using `iso-base/utf8`'s ASCII fast path
 * for short strings.
 *
 * @param text - String to encode.
 */
export function encodeUtf8(text: string): Uint8Array {
  return utf8.decode(text)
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
    return utf8Strict.encode(bytes)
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
