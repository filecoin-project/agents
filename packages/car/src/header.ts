/**
 * Canonical DAG-CBOR codec for CARv1 headers (`{ roots: Cid[], version: 1 }`)
 * backed by `iso-cbor`.
 *
 * Matches deterministic DAG-CBOR byte-for-byte without `@ipld/dag-cbor` or
 * `cborg`.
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
import { CborError, decode as cborDecode } from 'iso-cbor'
import { CID_TAG, encode as dagCborEncode } from 'iso-cbor/dag'
import { headLength } from 'iso-cbor/primitives'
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

/** Private marker distinguishing a decoded CBOR tag-42 CID from arbitrary values. */
class DecodedRoot {
  readonly cid: Cid

  constructor(cid: Cid) {
    this.cid = cid
  }
}

const HEADER_ENCODE_OPTIONS = Object.freeze({
  encodeCid(value: unknown): Uint8Array | undefined {
    if (
      typeof value === 'object' &&
      value !== null &&
      'bytes' in value &&
      (value as { bytes?: unknown }).bytes instanceof Uint8Array
    ) {
      return (value as { bytes: Uint8Array }).bytes
    }
    return undefined
  },
})

const HEADER_DECODE_OPTIONS = Object.freeze({
  useMaps: false,
  strictIntegers: true,
  rejectFloats: true,
  rejectDuplicateKeys: true,
  checkCanonicalOrder: false,
  rejectInvalidUtf8: true,
  allowIndefinite: false,
  allowUndefined: false,
  allowSimpleValues: false,
  allowNaN: false,
  allowInfinity: false,
  allowBigInt: true,
  decodeBignumTags: false,
  allowUnknownTags: false,
  maxDepth: 8,
  tags: Object.freeze({
    [CID_TAG]: (value: unknown): DecodedRoot => {
      if (!(value instanceof Uint8Array) || value.length < 2) {
        throw new CarError(
          'invalid-header',
          'CAR header CID tag 42 must wrap a non-empty byte string'
        )
      }
      if (value[0] !== 0x00) {
        throw new CarError(
          'invalid-header',
          'DAG-CBOR CID tag 42 must begin with identity multibase prefix 0x00'
        )
      }
      try {
        return new DecodedRoot(decodeCid(new Uint8Array(value.subarray(1))))
      } catch (error) {
        throw new CarError('invalid-cid', 'Invalid CID in CAR header roots', {
          cause: error,
        })
      }
    },
  }),
})

/**
 * Validate that a decoded CARv1 header CBOR body length is non-zero and
 * within `maxHeaderBytes`.
 *
 * @param length - Decoded header length varint value.
 * @param maxHeaderBytes - Maximum permitted header length in bytes.
 * @throws {CarError} `invalid-header` when `length` is `0`, or `header-too-large` when it exceeds `maxHeaderBytes`.
 * @internal
 */
export function assertHeaderLength(
  length: number,
  maxHeaderBytes: number
): void {
  if (length === 0) {
    throw new CarError('invalid-header', 'CAR header length cannot be 0')
  }
  if (length > maxHeaderBytes) {
    throw new CarError(
      'header-too-large',
      `CAR header of length ${length} exceeds maxAllowedHeaderSize of ${maxHeaderBytes}`
    )
  }
}

/**
 * Compute the exact encoded byte length of a CARv1 header (leading length
 * varint + canonical DAG-CBOR body) without allocating.
 *
 * @param roots - Root CIDs (or raw CID bytes).
 */
export function carHeaderLength(roots: readonly CidInput[]): number {
  // 0xa2 (1) + "roots" (6) + array head + "version" (8) + 0x01 (1)
  let bodyLen = 1 + 6 + headLength(roots.length) + 8 + 1
  for (let i = 0; i < roots.length; i++) {
    const taggedLen = 1 + toCidBytes(roots[i] as CidInput).length
    // tag 42 (2 bytes: 0xd8 0x2a) + bstr head + 0x00 + cid bytes
    bodyLen += 2 + headLength(taggedLen) + taggedLen
  }
  return varintLength(bodyLen) + bodyLen
}

/**
 * Whether `root` is a non-`Uint8Array` CID object with same-realm `Uint8Array`
 * bytes that `iso-cbor` will pass straight to `HEADER_ENCODE_OPTIONS.encodeCid`.
 */
function isDirectCidObject(root: CidInput): boolean {
  return (
    typeof root === 'object' &&
    root !== null &&
    !(root instanceof Uint8Array) &&
    'bytes' in root &&
    root.bytes instanceof Uint8Array
  )
}

/**
 * Normalize `roots` so raw or cross-realm `Uint8Array` inputs are wrapped in
 * `{ bytes }` objects and always encoded as DAG-CBOR Tag 42 CIDs rather than
 * plain byte strings.
 */
function normalizeHeaderRoots(
  roots: readonly CidInput[]
): readonly ({ readonly bytes: Uint8Array } | CidInput)[] {
  for (let i = 0; i < roots.length; i++) {
    if (!isDirectCidObject(roots[i] as CidInput)) {
      const normalized = new Array<{ readonly bytes: Uint8Array }>(roots.length)
      for (let j = 0; j < roots.length; j++) {
        normalized[j] = { bytes: toCidBytes(roots[j] as CidInput) }
      }
      return normalized
    }
  }
  return roots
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
  const body = dagCborEncode(
    { roots: normalizeHeaderRoots(roots), version: 1 },
    HEADER_ENCODE_OPTIONS
  )
  const prefixLen = varintLength(body.length)
  const out = new Uint8Array(prefixLen + body.length)
  writeVarint(out, 0, body.length)
  out.set(body, prefixLen)
  return out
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
  let decoded: unknown
  try {
    decoded = cborDecode(body, HEADER_DECODE_OPTIONS)
  } catch (error) {
    if (error instanceof CarError) throw error
    if (error instanceof CborError) {
      throw new CarError(
        error.code === 'truncated' ? 'truncated' : 'invalid-header',
        error.message,
        { cause: error }
      )
    }
    throw error
  }

  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    Array.isArray(decoded) ||
    decoded instanceof Uint8Array ||
    decoded instanceof DecodedRoot
  ) {
    throw new CarError('invalid-header', 'CAR header must be a CBOR map')
  }

  const record = decoded as Record<string, unknown>

  if (!Object.hasOwn(record, 'version')) {
    throw new CarError('invalid-header', 'CAR header is missing "version"')
  }
  const version = record.version
  if (
    (typeof version !== 'number' || !Number.isInteger(version)) &&
    typeof version !== 'bigint'
  ) {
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

  for (const key of Object.keys(record)) {
    if (key !== 'version' && key !== 'roots') {
      throw new CarError('invalid-header', 'Unexpected key in CARv1 header')
    }
  }

  if (!Object.hasOwn(record, 'roots')) {
    throw new CarError('invalid-header', 'CAR header is missing "roots"')
  }
  if (!Array.isArray(record.roots)) {
    throw new CarError('invalid-header', 'CAR header "roots" must be an array')
  }

  const roots = new Array<Cid>(record.roots.length)
  for (let i = 0; i < record.roots.length; i++) {
    const item: unknown = record.roots[i]
    if (!(item instanceof DecodedRoot)) {
      throw new CarError(
        'invalid-header',
        'CAR header roots must be DAG-CBOR tag 42 CIDs'
      )
    }
    roots[i] = item.cid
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
  assertHeaderLength(bodyLen, maxHeaderBytes)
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
