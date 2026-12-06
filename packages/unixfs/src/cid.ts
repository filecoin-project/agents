/**
 * Minimal zero-dependency CIDv0 and CIDv1 codec, multihash decoding, base32 /
 * base58 string formatting, and WebCrypto SHA-256 block hashing.
 *
 * Structural compatibility with `multiformats` `CID`: any object exposing
 * `{ bytes: Uint8Array }` is accepted as a {@link CidInput}, and every decoded
 * or constructed {@link Cid} exposes `version`, `code`, `multihash`, `bytes`,
 * and `toString()`.
 *
 * @see https://github.com/multiformats/cid
 * @see https://github.com/multiformats/multihash
 * @module
 */

import { UnixFSError } from './errors.ts'
import { SMALL_SHA256_THRESHOLD, sha256Sync } from './sha256.ts'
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

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/** Encode bytes as RFC 4648 lowercase base32 without padding, prefixed with `b`. */
function encodeBase32Multibase(bytes: Uint8Array): string {
  let out = 'b'
  let bits = 0
  let value = 0
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | (bytes[i] as number)
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]
  }
  return out
}

/** Encode bytes as Bitcoin base58btc (used by CIDv0). */
function encodeBase58(bytes: Uint8Array): string {
  let zeros = 0
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++
  const digits: number[] = []
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] as number
    for (let j = 0; j < digits.length; j++) {
      carry += (digits[j] as number) << 8
      digits[j] = carry % 58
      carry = Math.floor(carry / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  let out = '1'.repeat(zeros)
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i] as number]
  }
  return out
}

function makeCid(
  version: 0 | 1,
  code: number,
  multihash: MultihashDigest,
  bytes: Uint8Array
): Cid {
  let cached: string | undefined
  return {
    version,
    code,
    multihash,
    bytes,
    toString(): string {
      if (cached === undefined) {
        cached =
          version === 0 ? encodeBase58(bytes) : encodeBase32Multibase(bytes)
      }
      return cached
    },
  }
}

/**
 * Validate binary CIDv0 or CIDv1 framing without allocating a {@link Cid}
 * object.
 *
 * @param bytes - Exact binary CID bytes.
 * @throws {UnixFSError} `invalid-cid` if `bytes` is empty, truncated, has trailing bytes, or uses an unsupported version.
 * @internal
 */
export function validateCidBytes(bytes: Uint8Array): void {
  const len = bytes.length
  if (len === 0) {
    throw new UnixFSError('invalid-cid', 'CID bytes cannot be empty')
  }
  // Fast path: standard 36-byte CIDv1 with 1-byte codec and sha2-256.
  if (
    len === 36 &&
    bytes[0] === 0x01 &&
    (bytes[1] as number) < 0x80 &&
    bytes[2] === SHA256_CODE &&
    bytes[3] === 0x20
  ) {
    return
  }
  // Fast path: 34-byte CIDv0 (`0x12 0x20 <32 bytes>`).
  if (len === 34 && bytes[0] === SHA256_CODE && bytes[1] === 0x20) {
    return
  }
  const reader = new WireReader(bytes)
  let versionBig: bigint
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
    const codecBig = reader.readMinimalVarint()
    const hashCodeBig = reader.readMinimalVarint()
    const digestLenBig = reader.readMinimalVarint()
    if (
      codecBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      hashCodeBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      digestLenBig > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new UnixFSError('invalid-cid', 'CID header integer out of range')
    }
    if (reader.pos + Number(digestLenBig) !== len) {
      throw new UnixFSError(
        'invalid-cid',
        'CID multihash digest length does not match byte length'
      )
    }
  } catch (error) {
    if (error instanceof UnixFSError) throw error
    throw new UnixFSError('invalid-cid', 'Malformed CID bytes', {
      cause: error,
    })
  }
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
 * @throws {UnixFSError} `invalid-cid` if the CID is empty, truncated, uses non-minimal varints, or has an unsupported version.
 */
export function decodeCidPrefix(
  bytes: Uint8Array,
  offset = 0
): { cid: Cid; nextOffset: number } {
  const len = bytes.length
  if (!Number.isInteger(offset) || offset < 0 || offset >= len) {
    throw new UnixFSError('invalid-cid', 'CID bytes cannot be empty')
  }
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
    const cidBytes =
      offset === 0 && end === len ? bytes : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: SHA256_CODE,
      size: 32,
      digest: bytes.subarray(offset + 4, end),
      bytes: bytes.subarray(offset + 2, end),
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
    const cidBytes =
      offset === 0 && end === len ? bytes : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: SHA256_CODE,
      size: 32,
      digest: bytes.subarray(offset + 2, end),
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
    const cidBytes =
      offset === 0 && end === len ? bytes : bytes.subarray(offset, end)
    const multihash: MultihashDigest = {
      code: Number(hashCodeBig),
      size: digestLen,
      digest: bytes.subarray(reader.pos, end),
      bytes: bytes.subarray(mhStart, end),
    }
    return {
      cid: makeCid(1, Number(codecBig), multihash, cidBytes),
      nextOffset: end,
    }
  } catch (error) {
    if (error instanceof UnixFSError) throw error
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
 * Compute the SHA2-256 digest of `bytes`.
 *
 * Uses a synchronous inline SHA-256 for small inputs (`<= 1 KiB`) to avoid the
 * async WebCrypto bridge overhead, and WebCrypto `crypto.subtle.digest` for
 * larger inputs to use hardware SHA-256 acceleration.
 *
 * @param bytes - Input bytes to hash.
 */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length <= SMALL_SHA256_THRESHOLD) {
    return sha256Sync(bytes)
  }
  const digest = await crypto.subtle.digest('SHA-256', asBufferSource(bytes))
  return new Uint8Array(digest)
}

/**
 * Hash a block with SHA2-256 and return its CIDv1 synchronously for small
 * blocks (`<= SMALL_SHA256_THRESHOLD`), or as a `Promise` via WebCrypto for
 * larger blocks.
 *
 * @internal
 */
export function hashBlockMaybeSync(
  bytes: Uint8Array,
  codec: number
): Cid | Promise<Cid> {
  if (bytes.length <= SMALL_SHA256_THRESHOLD) {
    return createCidV1(codec, sha256Sync(bytes), SHA256_CODE)
  }
  return crypto.subtle
    .digest('SHA-256', asBufferSource(bytes))
    .then((digest) => createCidV1(codec, new Uint8Array(digest), SHA256_CODE))
}

/**
 * Hash a block with SHA2-256 and return its CIDv1 for `codec`.
 *
 * @param bytes - Encoded block bytes.
 * @param codec - Multicodec code ({@link RAW_CODEC} or {@link DAG_PB_CODEC}).
 */
export function hashBlock(bytes: Uint8Array, codec: number): Promise<Cid> {
  return Promise.resolve(hashBlockMaybeSync(bytes, codec))
}

/**
 * Return whether two byte arrays have identical length and contents.
 *
 * @param a - First byte array.
 * @param b - Second byte array.
 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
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
 * Uses synchronous SHA2-256 for small blocks (`<= 1 KiB`) and WebCrypto
 * `crypto.subtle.digest` for larger blocks.
 *
 * @param cid - Expected block CID.
 * @param bytes - Block bytes to verify.
 * @throws {UnixFSError} `block-mismatch` when the digest differs, or `unsupported` for other multihash codes.
 */
export async function verifyBlock(cid: Cid, bytes: Uint8Array): Promise<void> {
  const { code, digest } = cid.multihash
  if (code === SHA256_CODE) {
    const hash =
      bytes.length <= SMALL_SHA256_THRESHOLD
        ? sha256Sync(bytes)
        : new Uint8Array(
            await crypto.subtle.digest('SHA-256', asBufferSource(bytes))
          )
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
