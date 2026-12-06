/**
 * Zero-dependency canonical DAG-CBOR codec for CARv1 headers
 * (`{ roots: Cid[], version: 1 }`).
 *
 * Replaces `@ipld/dag-cbor` and `cborg` for CARv1 framing while matching
 * deterministic DAG-CBOR byte-for-byte.
 *
 * @see https://ipld.io/specs/transport/car/carv1/#header
 * @see https://ipld.io/specs/codecs/dag-cbor/spec/
 * @module
 */

import {
  type Cid,
  type CidInput,
  decodeCid,
  toCidBytes,
  varintLength,
  writeVarint,
} from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'
import { readCarVarint } from './section.ts'

/** Default maximum CARv1 header CBOR body length in bytes (64 KiB). */
export const DEFAULT_MAX_HEADER_BYTES = 64 * 1024

/** Decoded CARv1 header. */
export interface CarHeader {
  /** CAR format version (always `1`). */
  readonly version: 1
  /** Root CIDs listed in the header. */
  readonly roots: readonly Cid[]
}

// Canonical DAG-CBOR byte sequences for map key literals.
// In DAG-CBOR deterministic order, shorter strings sort first: "roots" (5) before "version" (7).
const KEY_ROOTS = new Uint8Array([0x65, 0x72, 0x6f, 0x6f, 0x74, 0x73]) // "roots"
const KEY_VERSION = new Uint8Array([
  0x67, 0x76, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e,
]) // "version"

/** Byte length of a CBOR initial byte + argument for a non-negative uint32. */
function cborHeadLength(value: number): number {
  if (value < 24) return 1
  if (value < 0x100) return 2
  if (value < 0x10000) return 3
  return 5
}

/** Write a CBOR major type + unsigned uint32 argument, returning the next offset. */
function writeCborHead(
  target: Uint8Array,
  offset: number,
  major: number,
  value: number
): number {
  const high = major << 5
  if (value < 24) {
    target[offset] = high | value
    return offset + 1
  }
  if (value < 0x100) {
    target[offset] = high | 24
    target[offset + 1] = value
    return offset + 2
  }
  if (value < 0x10000) {
    target[offset] = high | 25
    target[offset + 1] = value >>> 8
    target[offset + 2] = value & 0xff
    return offset + 3
  }
  target[offset] = high | 26
  target[offset + 1] = (value >>> 24) & 0xff
  target[offset + 2] = (value >>> 16) & 0xff
  target[offset + 3] = (value >>> 8) & 0xff
  target[offset + 4] = value & 0xff
  return offset + 5
}

/** Compute the CBOR body byte length of `{ roots, version: 1 }` without allocating. */
function carHeaderBodyLength(rootByteLengths: readonly number[]): number {
  // 0xa2 (1) + "roots" (6) + array head + items + "version" (8) + 0x01 (1)
  let len = 1 + 6 + cborHeadLength(rootByteLengths.length) + 8 + 1
  for (let i = 0; i < rootByteLengths.length; i++) {
    const taggedLen = 1 + (rootByteLengths[i] as number) // 0x00 multibase prefix + cid bytes
    len += 2 + cborHeadLength(taggedLen) + taggedLen // 0xd8 0x2a (tag 42) + bytes head + bytes
  }
  return len
}

/**
 * Compute the exact encoded byte length of a CARv1 header (leading length
 * varint + canonical DAG-CBOR body) without allocating.
 *
 * @param roots - Root CIDs (or raw CID bytes).
 */
export function carHeaderLength(roots: readonly CidInput[]): number {
  const lengths = new Array<number>(roots.length)
  for (let i = 0; i < roots.length; i++) {
    lengths[i] = toCidBytes(roots[i] as CidInput).length
  }
  const bodyLen = carHeaderBodyLength(lengths)
  return varintLength(bodyLen) + bodyLen
}

/**
 * Encode a CARv1 header (`varint(len) || canonical DAG-CBOR { roots, version: 1 }`).
 *
 * Emits bytes identical to `@ipld/car`'s `CarWriter` and `@ipld/dag-cbor`'s
 * `encode({ roots, version: 1 })`.
 *
 * @param roots - Root CIDs (or raw CID bytes).
 */
export function encodeCarHeader(roots: readonly CidInput[]): Uint8Array {
  const cidBytesList = new Array<Uint8Array>(roots.length)
  const lengths = new Array<number>(roots.length)
  for (let i = 0; i < roots.length; i++) {
    const cidBytes = toCidBytes(roots[i] as CidInput)
    cidBytesList[i] = cidBytes
    lengths[i] = cidBytes.length
  }
  const bodyLen = carHeaderBodyLength(lengths)
  const prefixLen = varintLength(bodyLen)
  const out = new Uint8Array(prefixLen + bodyLen)

  let pos = writeVarint(out, 0, bodyLen)
  out[pos++] = 0xa2 // map(2)
  out.set(KEY_ROOTS, pos)
  pos += KEY_ROOTS.length
  pos = writeCborHead(out, pos, 4, cidBytesList.length)
  for (let i = 0; i < cidBytesList.length; i++) {
    const cidBytes = cidBytesList[i] as Uint8Array
    out[pos++] = 0xd8 // tag (1-byte arg)
    out[pos++] = 42 // DAG-CBOR CID tag 42
    pos = writeCborHead(out, pos, 2, cidBytes.length + 1)
    out[pos++] = 0x00 // identity multibase prefix required by DAG-CBOR tag 42
    out.set(cidBytes, pos)
    pos += cidBytes.length
  }
  out.set(KEY_VERSION, pos)
  pos += KEY_VERSION.length
  out[pos++] = 0x01 // uint(1)
  return out
}

interface CborCursor {
  readonly bytes: Uint8Array
  pos: number
}

/** Read a CBOR head (major type 0..7 and uint32 argument), rejecting indefinite or non-minimal encodings. */
function readCborHead(cursor: CborCursor): { major: number; value: number } {
  const { bytes } = cursor
  if (cursor.pos >= bytes.length) {
    throw new CarError('truncated', 'Unexpected end of CAR header')
  }
  const first = bytes[cursor.pos++] as number
  const major = first >>> 5
  const ai = first & 0x1f
  if (ai < 24) return { major, value: ai }
  if (ai === 24) {
    if (cursor.pos >= bytes.length) {
      throw new CarError('truncated', 'Unexpected end of CAR header')
    }
    const v = bytes[cursor.pos++] as number
    if (v < 24) {
      throw new CarError('invalid-header', 'Non-minimal CBOR integer in header')
    }
    return { major, value: v }
  }
  if (ai === 25) {
    if (cursor.pos + 2 > bytes.length) {
      throw new CarError('truncated', 'Unexpected end of CAR header')
    }
    const v =
      ((bytes[cursor.pos] as number) << 8) | (bytes[cursor.pos + 1] as number)
    cursor.pos += 2
    if (v < 0x100) {
      throw new CarError('invalid-header', 'Non-minimal CBOR integer in header')
    }
    return { major, value: v }
  }
  if (ai === 26) {
    if (cursor.pos + 4 > bytes.length) {
      throw new CarError('truncated', 'Unexpected end of CAR header')
    }
    const v =
      ((bytes[cursor.pos] as number) * 0x1000000 +
        (((bytes[cursor.pos + 1] as number) << 16) |
          ((bytes[cursor.pos + 2] as number) << 8) |
          (bytes[cursor.pos + 3] as number))) >>>
      0
    cursor.pos += 4
    if (v < 0x10000) {
      throw new CarError('invalid-header', 'Non-minimal CBOR integer in header')
    }
    return { major, value: v }
  }
  throw new CarError(
    'invalid-header',
    'Unsupported CBOR additional info in CAR header'
  )
}

/** Check whether `bytes[offset..offset+len]` equals ASCII `literal`. */
function matchAscii(
  bytes: Uint8Array,
  offset: number,
  len: number,
  literal: string
): boolean {
  if (len !== literal.length) return false
  for (let i = 0; i < len; i++) {
    if (bytes[offset + i] !== literal.charCodeAt(i)) return false
  }
  return true
}

/**
 * Decode a CARv1 DAG-CBOR header body (without its leading length varint).
 *
 * Accepts `{ roots, version: 1 }` in either key order, rejects non-v1 versions
 * (including CARv2 pragmas) with `unsupported-version`, and rejects unknown
 * keys, duplicate keys, trailing bytes, non-tag-42 roots, or malformed CIDs.
 *
 * @param body - Exact CBOR body bytes of the CAR header.
 * @throws {CarError} `unsupported-version`, `invalid-header`, `invalid-cid`, or `truncated`.
 */
export function decodeCarHeaderBody(body: Uint8Array): CarHeader {
  const cursor: CborCursor = { bytes: body, pos: 0 }
  const map = readCborHead(cursor)
  if (map.major !== 5) {
    throw new CarError('invalid-header', 'CAR header must be a CBOR map')
  }

  let version: number | undefined
  let roots: Cid[] | undefined

  for (let i = 0; i < map.value; i++) {
    const keyHead = readCborHead(cursor)
    if (keyHead.major !== 3) {
      throw new CarError(
        'invalid-header',
        'CAR header map keys must be text strings'
      )
    }
    const keyStart = cursor.pos
    const keyEnd = keyStart + keyHead.value
    if (keyEnd > body.length) {
      throw new CarError('truncated', 'Unexpected end of CAR header key')
    }
    cursor.pos = keyEnd

    if (matchAscii(body, keyStart, keyHead.value, 'version')) {
      if (version !== undefined) {
        throw new CarError(
          'invalid-header',
          'Duplicate "version" key in CAR header'
        )
      }
      const val = readCborHead(cursor)
      if (val.major === 0) {
        version = val.value
      } else if (val.major === 1) {
        throw new CarError(
          'unsupported-version',
          `Invalid CAR version: ${-1 - val.value} (expected 1)`
        )
      } else {
        throw new CarError(
          'invalid-header',
          'CAR header "version" must be an integer'
        )
      }
      if (version !== 1) {
        throw new CarError(
          'unsupported-version',
          `Invalid CAR version: ${version} (expected 1)`
        )
      }
    } else if (matchAscii(body, keyStart, keyHead.value, 'roots')) {
      if (roots !== undefined) {
        throw new CarError(
          'invalid-header',
          'Duplicate "roots" key in CAR header'
        )
      }
      const arr = readCborHead(cursor)
      if (arr.major !== 4) {
        throw new CarError(
          'invalid-header',
          'CAR header "roots" must be an array'
        )
      }
      // Each DAG-CBOR tag-42 root needs at least 5 bytes (tag 42 + bstr head + 0x00 + CID).
      if (arr.value * 5 > body.length - cursor.pos) {
        throw new CarError('truncated', 'Unexpected end of CAR header roots')
      }
      roots = []
      for (let r = 0; r < arr.value; r++) {
        const tag = readCborHead(cursor)
        if (tag.major !== 6 || tag.value !== 42) {
          throw new CarError(
            'invalid-header',
            'CAR header roots must be DAG-CBOR tag 42 CIDs'
          )
        }
        const bstr = readCborHead(cursor)
        if (bstr.major !== 2 || bstr.value < 2) {
          throw new CarError(
            'invalid-header',
            'CAR header CID tag 42 must wrap a non-empty byte string'
          )
        }
        const start = cursor.pos
        const end = start + bstr.value
        if (end > body.length) {
          throw new CarError(
            'truncated',
            'Unexpected end of CAR header root CID'
          )
        }
        cursor.pos = end
        if (body[start] !== 0x00) {
          throw new CarError(
            'invalid-header',
            'DAG-CBOR CID tag 42 must begin with identity multibase prefix 0x00'
          )
        }
        try {
          roots.push(decodeCid(new Uint8Array(body.subarray(start + 1, end))))
        } catch (error) {
          throw new CarError('invalid-cid', 'Invalid CID in CAR header roots', {
            cause: error,
          })
        }
      }
    } else {
      throw new CarError('invalid-header', 'Unexpected key in CARv1 header')
    }
  }

  if (cursor.pos !== body.length) {
    throw new CarError(
      'invalid-header',
      'Trailing bytes after CAR header CBOR map'
    )
  }
  if (version === undefined) {
    throw new CarError('invalid-header', 'CAR header is missing "version"')
  }
  if (roots === undefined) {
    throw new CarError('invalid-header', 'CAR header is missing "roots"')
  }
  return { version: 1, roots }
}

/**
 * Decode a CARv1 header (leading length varint + CBOR body) from the start of
 * `bytes`, returning the decoded header and the byte offset of the first block
 * section.
 *
 * @param bytes - CAR buffer (or prefix containing at least the full header).
 * @param options - Optional maximum header body size limit (defaults to 64 KiB).
 * @throws {CarError} On oversized, truncated, non-v1, or malformed headers.
 */
export function decodeCarHeader(
  bytes: Uint8Array,
  options: { maxHeaderBytes?: number | undefined } = {}
): { header: CarHeader; nextOffset: number } {
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES
  const lengthVarint = readCarVarint(bytes, 0)
  if (lengthVarint === undefined) {
    throw new CarError(
      'truncated',
      'Unexpected end of data while reading CAR header length'
    )
  }
  const [bodyLen, prefixLen] = lengthVarint
  if (bodyLen === 0) {
    throw new CarError('invalid-header', 'CAR header length cannot be 0')
  }
  if (bodyLen > maxHeaderBytes) {
    throw new CarError(
      'header-too-large',
      `CAR header of length ${bodyLen} exceeds maxAllowedHeaderSize of ${maxHeaderBytes}`
    )
  }
  const nextOffset = prefixLen + bodyLen
  if (nextOffset > bytes.length) {
    throw new CarError(
      'truncated',
      'Unexpected end of data while reading CAR header'
    )
  }
  const header = decodeCarHeaderBody(bytes.subarray(prefixLen, nextOffset))
  return { header, nextOffset }
}
