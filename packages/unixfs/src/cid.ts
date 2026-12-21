/**
 * Minimal zero-dependency CIDv0 and CIDv1 codec, multihash decoding, string
 * parsing and formatting (`b` base32, `k` base36, `z` base58btc, and CIDv0
 * `Qm…`), and WebCrypto SHA-256 block hashing.
 *
 * Structural compatibility with IPLD / `multiformats` `CID`: any object
 * exposing `{ bytes: Uint8Array }` is accepted as a {@link CidInput}, and
 * every decoded or constructed {@link Cid} exposes `version`, `code`,
 * `multihash`, `bytes`, `toString()`, and the non-enumerable `'/'` marker
 * referencing `bytes` for runtime `CID.asCID` interoperability.
 *
 * @see https://github.com/multiformats/cid
 * @see https://github.com/multiformats/multihash
 * @module
 */

import { UnixFSError } from './errors.ts'
import {
  decodeBase58,
  decodeMultibase,
  encodeBase58,
  encodeMultibase,
  type MultibaseName,
} from './multibase.ts'
import { varintLength, writeVarintFast } from './varint.ts'
import { isUint8Array, toLocalUint8Array, WireReader } from './wire.ts'

/** Multicodec for raw binary leaves. */
export const RAW_CODEC = 0x55

/** Multicodec for DAG-PB (UnixFS) nodes. */
export const DAG_PB_CODEC = 0x70

/** Multihash code for SHA2-256. */
export const SHA256_CODE = 0x12

/** Multihash code for identity (inline) digests. */
export const IDENTITY_CODE = 0x00

/** Digest length in bytes for SHA2-256. */
export const SHA256_LENGTH = 32

/** Decoded multihash components of a {@link Cid}. */
export interface MultihashDigest {
  /** Multihash algorithm code (for example `0x12` for SHA2-256). */
  readonly code: number
  /** Digest length in bytes. */
  readonly size: number
  /** Raw digest bytes. */
  readonly digest: Uint8Array
  /** Full encoded multihash bytes (`code || size || digest`). */
  readonly bytes: Uint8Array
}

/** A decoded or constructed CIDv0 or CIDv1. */
export interface Cid {
  /** CID version (`0` or `1`). */
  readonly version: 0 | 1
  /** Multicodec code (`0x70` for dag-pb, `0x55` for raw, etc.). */
  readonly code: number
  /** Multihash digest. */
  readonly multihash: MultihashDigest
  /** Exact binary CID encoding. */
  readonly bytes: Uint8Array
  /** Canonical string representation (base58btc for CIDv0, base32lower with `b` prefix for CIDv1). */
  toString(): string
}

/** Anything accepted as a CID when encoding links: raw bytes, a {@link Cid}, or a `multiformats` `CID`. */
export type CidInput = Uint8Array | { readonly bytes: Uint8Array }

/** A content-addressed block: a decoded {@link Cid} and its payload bytes. */
export interface Block {
  /** Block content identifier. */
  readonly cid: Cid
  /** Raw block payload bytes. */
  readonly bytes: Uint8Array
}

/** Extract the raw binary bytes from a {@link CidInput}. */
export function toCidBytes(input: CidInput): Uint8Array {
  if (isUint8Array(input)) {
    return toLocalUint8Array(input)
  }
  if (
    typeof input === 'object' &&
    input !== null &&
    isUint8Array(input.bytes)
  ) {
    return toLocalUint8Array(input.bytes)
  }
  throw new UnixFSError(
    'invalid-cid',
    'CID input must be a Uint8Array or an object with Uint8Array bytes'
  )
}

/** Internal `Cid` implementation with prototype IPLD link marker (`'/'`) and cached base32/base58 formatting. */
class CidValue implements Cid {
  readonly version: 0 | 1
  readonly code: number
  readonly multihash: MultihashDigest
  readonly bytes: Uint8Array
  #cached: string | undefined

  constructor(
    version: 0 | 1,
    code: number,
    multihash: MultihashDigest,
    bytes: Uint8Array,
    initialString?: string
  ) {
    this.version = version
    this.code = code
    this.multihash = multihash
    this.bytes = bytes
    this.#cached = initialString
  }

  /**
   * Standard IPLD link marker (`cid['/'] === cid.bytes`) so third-party IPLD
   * libraries recognizing `CID.asCID` accept our `Cid` at runtime without
   * leaking an enumerable key into object inspection or deep-equality checks.
   */
  get '/'(): Uint8Array {
    return this.bytes
  }

  toString(): string {
    if (this.#cached === undefined) {
      this.#cached =
        this.version === 0
          ? encodeBase58(this.bytes)
          : encodeMultibase(this.bytes, 'base32')
    }
    return this.#cached
  }
}

/**
 * Return whether `input` is a {@link Cid} already constructed or validated by
 * this package.
 *
 * @internal
 */
export function isValidatedCid(input: CidInput): input is Cid {
  return input instanceof CidValue
}

function makeCid(
  version: 0 | 1,
  code: number,
  multihash: MultihashDigest,
  bytes: Uint8Array,
  initialString?: string
): Cid {
  return new CidValue(version, code, multihash, bytes, initialString)
}

/** Options for {@link decodeCidPrefix}. */
export interface DecodeCidPrefixOptions {
  /**
   * Copy decoded CID bytes into a standalone `ArrayBuffer` so retaining the
   * returned {@link Cid} (or its `multihash`) never pins a larger caller
   * buffer. Defaults to `false`.
   */
  readonly copy?: boolean | undefined
}

/**
 * Decode a binary CIDv0 or CIDv1 starting at `offset` in `bytes`, returning
 * the decoded {@link Cid} and the byte offset immediately after it.
 *
 * Unlike {@link decodeCid}, trailing bytes after the CID are allowed (for
 * example CARv1 sections that store `cid || block`).
 *
 * @param bytes - Buffer containing a binary CID at `offset`.
 * @param offset - Starting byte offset (defaults to `0`).
 * @param options - Optional decoding behavior (such as copying CID bytes into an owned buffer).
 * @throws {UnixFSError} `invalid-cid` if the CID is empty, truncated, uses non-minimal varints, or has an unsupported version.
 */
export function decodeCidPrefix(
  bytes: Uint8Array,
  offset = 0,
  options?: DecodeCidPrefixOptions
): { cid: Cid; nextOffset: number } {
  const len = bytes.length
  if (!Number.isInteger(offset) || offset < 0 || offset >= len) {
    throw new UnixFSError('invalid-cid', 'CID bytes cannot be empty')
  }
  const copy = options?.copy === true
  const remaining = len - offset
  // Fast path: standard 36-byte CIDv1 with 1-byte codec and sha2-256.
  if (
    remaining >= 36 &&
    bytes[offset] === 0x01 &&
    (bytes[offset + 1] as number) < 0x80 &&
    bytes[offset + 2] === SHA256_CODE &&
    bytes[offset + 3] === 0x20
  ) {
    const end = offset + 36
    const cidBytes = copy
      ? bytes.slice(offset, end)
      : offset === 0 && end === len
        ? bytes
        : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: SHA256_CODE,
      size: 32,
      digest: cidBytes.subarray(4),
      bytes: cidBytes.subarray(2),
    }
    return {
      cid: makeCid(1, bytes[offset + 1] as number, multihash, cidBytes),
      nextOffset: end,
    }
  }
  // CIDv0: raw 34-byte sha2-256 multihash (`0x12 0x20 <32 bytes>`).
  if (
    remaining >= 34 &&
    bytes[offset] === SHA256_CODE &&
    bytes[offset + 1] === 0x20
  ) {
    const end = offset + 34
    const cidBytes = copy
      ? bytes.slice(offset, end)
      : offset === 0 && end === len
        ? bytes
        : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: SHA256_CODE,
      size: 32,
      digest: cidBytes.subarray(2),
      bytes: cidBytes,
    }
    return {
      cid: makeCid(0, DAG_PB_CODEC, multihash, cidBytes),
      nextOffset: end,
    }
  }
  const reader = new WireReader(bytes, offset)
  let versionBig: bigint
  let codecBig: bigint
  let hashCodeBig: bigint
  let digestLenBig: bigint
  try {
    versionBig = reader.readMinimalVarint()
  } catch (error) {
    if (error instanceof UnixFSError && error.code === 'invalid-cid') {
      throw error
    }
    throw new UnixFSError('invalid-cid', 'Malformed CID version varint', {
      cause: error,
    })
  }
  if (versionBig !== 1n) {
    throw new UnixFSError(
      'invalid-cid',
      `Unsupported CID version ${versionBig}`
    )
  }
  try {
    codecBig = reader.readMinimalVarint()
    const mhStart = reader.pos
    hashCodeBig = reader.readMinimalVarint()
    digestLenBig = reader.readMinimalVarint()
    if (
      codecBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      hashCodeBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      digestLenBig > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new UnixFSError('invalid-cid', 'CID header integer out of range')
    }
    const digestLen = Number(digestLenBig)
    const end = reader.pos + digestLen
    if (end > len) {
      throw new UnixFSError(
        'invalid-cid',
        'CID multihash digest length exceeds buffer length'
      )
    }
    const cidBytes = copy
      ? bytes.slice(offset, end)
      : offset === 0 && end === len
        ? bytes
        : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: Number(hashCodeBig),
      size: digestLen,
      digest: cidBytes.subarray(reader.pos - offset),
      bytes: cidBytes.subarray(mhStart - offset),
    }
    return {
      cid: makeCid(1, Number(codecBig), multihash, cidBytes),
      nextOffset: end,
    }
  } catch (error) {
    if (error instanceof UnixFSError && error.code === 'invalid-cid') {
      throw error
    }
    throw new UnixFSError('invalid-cid', 'Malformed CID bytes', {
      cause: error,
    })
  }
}

/**
 * Decode a binary CIDv0 or CIDv1 and validate its multihash framing.
 *
 * @param bytes - Exact binary CID bytes.
 * @throws {UnixFSError} `invalid-cid` if `bytes` is empty, truncated, has trailing bytes, or uses an unsupported version.
 */
export function decodeCid(bytes: Uint8Array): Cid {
  const { cid, nextOffset } = decodeCidPrefix(bytes, 0)
  if (nextOffset !== bytes.length) {
    throw new UnixFSError(
      'invalid-cid',
      'CID multihash digest length does not match byte length'
    )
  }
  return cid
}

/**
 * Parse a CID string: CIDv0 (`Qm…` in base58btc) or CIDv1 with a supported
 * multibase prefix (`b` base32, `k` base36, or `z` base58btc).
 *
 * Rejects empty strings, unsupported prefixes, non-canonical base32, CIDv0
 * with a multibase prefix, CIDv1 without a multibase prefix, and malformed
 * binary CID framing.
 *
 * @param text - String-encoded CID.
 * @throws {UnixFSError} `invalid-cid` if `text` is not a valid CID string.
 * @see https://github.com/multiformats/cid#decoding-algorithm
 */
export function parseCid(text: string): Cid {
  if (typeof text !== 'string' || text.length === 0) {
    throw new UnixFSError('invalid-cid', 'CID string cannot be empty')
  }
  if (text[0] === 'Q') {
    let bytes: Uint8Array
    try {
      bytes = decodeBase58(text)
    } catch (error) {
      throw new UnixFSError('invalid-cid', 'Invalid base58btc CIDv0 string', {
        cause: error,
      })
    }
    const cid = decodeCid(bytes)
    if (cid.version !== 0) {
      throw new UnixFSError(
        'invalid-cid',
        'CIDv1 string must include a multibase prefix'
      )
    }
    return makeCid(0, cid.code, cid.multihash, cid.bytes, text)
  }
  let decoded: { base: MultibaseName; bytes: Uint8Array }
  try {
    decoded = decodeMultibase(text)
  } catch (error) {
    throw new UnixFSError(
      'invalid-cid',
      'Unsupported or invalid CID multibase',
      {
        cause: error,
      }
    )
  }
  const cid = decodeCid(decoded.bytes)
  if (cid.version !== 1) {
    throw new UnixFSError(
      'invalid-cid',
      'Version 0 CID string must not include a multibase prefix'
    )
  }
  if (decoded.base === 'base32') {
    return makeCid(1, cid.code, cid.multihash, cid.bytes, text)
  }
  return cid
}

/**
 * Format a {@link Cid} as a string in the given multibase encoding.
 *
 * Defaults to unprefixed base58btc for CIDv0 and `b`-prefixed base32 for
 * CIDv1. CIDv0 can only be formatted as `'base58btc'`.
 *
 * @param cid - Decoded or constructed CID.
 * @param base - Optional multibase encoding name.
 * @throws {UnixFSError} `invalid-cid` if a non-base58btc encoding is requested for a CIDv0.
 * @see https://github.com/multiformats/cid#string-representation
 */
export function formatCid(cid: Cid, base?: MultibaseName): string {
  if (cid.version === 0) {
    if (base !== undefined && base !== 'base58btc') {
      throw new UnixFSError(
        'invalid-cid',
        `Cannot encode CIDv0 in ${base} encoding`
      )
    }
    return cid.toString()
  }
  if (base === undefined || base === 'base32') {
    return cid.toString()
  }
  return encodeMultibase(cid.bytes, base)
}

/**
 * Construct a CIDv0 (`dag-pb`, `sha2-256`) from a 32-byte SHA2-256 digest.
 *
 * @param digest - 32-byte SHA2-256 digest.
 * @throws {UnixFSError} `invalid-cid` if `digest.length !== 32`.
 * @see https://github.com/multiformats/cid#cidv0
 */
export function createCidV0(digest: Uint8Array): Cid {
  if (digest.length !== SHA256_LENGTH) {
    throw new UnixFSError(
      'invalid-cid',
      `CIDv0 requires a ${SHA256_LENGTH}-byte SHA2-256 digest, got ${digest.length}`
    )
  }
  const bytes = new Uint8Array(2 + SHA256_LENGTH)
  bytes[0] = SHA256_CODE
  bytes[1] = SHA256_LENGTH
  bytes.set(digest, 2)
  const multihash: MultihashDigest = {
    code: SHA256_CODE,
    size: SHA256_LENGTH,
    digest: bytes.subarray(2),
    bytes,
  }
  return makeCid(0, DAG_PB_CODEC, multihash, bytes)
}

/**
 * Construct a CIDv1 from a multicodec, multihash digest, and hash code.
 *
 * @param codec - Multicodec code (for example {@link RAW_CODEC} or {@link DAG_PB_CODEC}).
 * @param digest - Raw digest bytes.
 * @param hashCode - Multihash algorithm code (defaults to {@link SHA256_CODE}).
 */
export function createCidV1(
  codec: number,
  digest: Uint8Array,
  hashCode = SHA256_CODE
): Cid {
  // Fast path: standard 36-byte CIDv1 with 1-byte codec and sha2-256 digest.
  if (
    hashCode === SHA256_CODE &&
    digest.length === SHA256_LENGTH &&
    codec >= 0 &&
    codec < 0x80 &&
    Number.isInteger(codec)
  ) {
    const bytes = new Uint8Array(36)
    bytes[0] = 0x01
    bytes[1] = codec
    bytes[2] = SHA256_CODE
    bytes[3] = SHA256_LENGTH
    bytes.set(digest, 4)
    const multihash: MultihashDigest = {
      code: SHA256_CODE,
      size: SHA256_LENGTH,
      digest: bytes.subarray(4),
      bytes: bytes.subarray(2),
    }
    return makeCid(1, codec, multihash, bytes)
  }
  const mhPrefixLen = varintLength(hashCode) + varintLength(digest.length)
  const cidPrefixLen = 1 + varintLength(codec)
  const bytes = new Uint8Array(cidPrefixLen + mhPrefixLen + digest.length)
  let pos = writeVarintFast(bytes, 0, 1)
  pos = writeVarintFast(bytes, pos, codec)
  const mhStart = pos
  pos = writeVarintFast(bytes, pos, hashCode)
  pos = writeVarintFast(bytes, pos, digest.length)
  bytes.set(digest, pos)
  const multihash: MultihashDigest = {
    code: hashCode,
    size: digest.length,
    digest: bytes.subarray(pos),
    bytes: bytes.subarray(mhStart),
  }
  return makeCid(1, codec, multihash, bytes)
}

/**
 * Return a `Uint8Array<ArrayBuffer>` view suitable for WebCrypto `digest`.
 *
 * Copies only when `bytes` is backed by a `SharedArrayBuffer`.
 */
function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  return new Uint8Array(bytes)
}

/**
 * Compute the SHA2-256 digest of `bytes` via WebCrypto `crypto.subtle.digest`.
 *
 * @param bytes - Input bytes to hash.
 */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', asBufferSource(bytes))
  return new Uint8Array(digest)
}

/**
 * Hash a block with SHA2-256 and return its CIDv1 for `codec`.
 *
 * @param bytes - Encoded block bytes.
 * @param codec - Multicodec code ({@link RAW_CODEC} or {@link DAG_PB_CODEC}).
 */
export async function hashBlock(
  bytes: Uint8Array,
  codec: number
): Promise<Cid> {
  return createCidV1(codec, await sha256(bytes), SHA256_CODE)
}

/**
 * Return whether two byte arrays have identical length and contents.
 *
 * @param a - First byte array.
 * @param b - Second byte array.
 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Return whether two binary CIDs have identical bytes.
 *
 * @param a - First CID.
 * @param b - Second CID.
 */
export function equalCidBytes(a: CidInput, b: CidInput): boolean {
  return equalBytes(toCidBytes(a), toCidBytes(b))
}

/**
 * Return whether two CIDs identify the same block: the same multicodec and
 * multihash bytes, regardless of CID version (`0` vs `1`).
 *
 * @param a - First CID.
 * @param b - Second CID.
 */
export function sameCid(a: Cid, b: Cid): boolean {
  return a.code === b.code && equalBytes(a.multihash.bytes, b.multihash.bytes)
}

/**
 * Return a CIDv0 representation of `cid` (returning `cid` itself if already v0).
 *
 * Only `dag-pb` (`0x70`) CIDs with a 32-byte `sha2-256` (`0x12`) multihash can
 * be represented as CIDv0.
 *
 * @param cid - CIDv0 or CIDv1.
 * @throws {UnixFSError} `invalid-cid` if `cid` cannot be represented as CIDv0.
 * @see https://github.com/multiformats/cid#cidv0
 */
export function toCidV0(cid: Cid): Cid {
  if (cid.version === 0) return cid
  if (cid.code !== DAG_PB_CODEC) {
    throw new UnixFSError(
      'invalid-cid',
      'Cannot convert a non dag-pb CID to CIDv0'
    )
  }
  if (
    cid.multihash.code !== SHA256_CODE ||
    cid.multihash.size !== SHA256_LENGTH
  ) {
    throw new UnixFSError(
      'invalid-cid',
      'Cannot convert a non sha2-256 CID to CIDv0'
    )
  }
  return createCidV0(cid.multihash.digest)
}

/**
 * Return a CIDv1 representation of `cid` (returning `cid` itself if already v1).
 *
 * @param cid - CIDv0 or CIDv1.
 */
export function toCidV1(cid: Cid): Cid {
  if (cid.version === 1) return cid
  return createCidV1(cid.code, cid.multihash.digest, cid.multihash.code)
}

/**
 * Return the inline payload bytes carried by an identity CID (`0x00`), or
 * `undefined` for any other multihash.
 *
 * @param cid - Decoded CID.
 */
export function inlineBlockBytes(cid: Cid): Uint8Array | undefined {
  return cid.multihash.code === IDENTITY_CODE ? cid.multihash.digest : undefined
}

/**
 * Return whether {@link verifyBlock} supports `cid`'s multihash (`sha2-256` or
 * `identity`).
 *
 * @param cid - Decoded CID.
 */
export function canVerifyBlock(cid: Cid): boolean {
  const { code } = cid.multihash
  return code === SHA256_CODE || code === IDENTITY_CODE
}

/**
 * Verify that `bytes` match `cid`'s multihash (`sha2-256` or `identity`).
 *
 * @param cid - Expected block CID.
 * @param bytes - Block bytes to verify.
 * @throws {UnixFSError} `block-mismatch` when the digest differs, or `unsupported` for other multihash codes.
 */
export async function verifyBlock(cid: Cid, bytes: Uint8Array): Promise<void> {
  const { code, digest } = cid.multihash
  if (code === SHA256_CODE) {
    const hash = await sha256(bytes)
    if (!equalBytes(hash, digest)) {
      throw new UnixFSError('block-mismatch', 'Block bytes do not match CID')
    }
    return
  }
  if (code === IDENTITY_CODE) {
    if (!equalBytes(bytes, digest)) {
      throw new UnixFSError('block-mismatch', 'Block bytes do not match CID')
    }
    return
  }
  throw new UnixFSError(
    'unsupported',
    `Unsupported multihash 0x${code.toString(16)}`
  )
}
