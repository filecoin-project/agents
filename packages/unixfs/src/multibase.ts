/**
 * Strict multibase codecs for base32 (RFC 4648 lowercase, unpadded), base36
 * (`[0-9a-z]`), and base58btc, backed by `iso-base`.
 *
 * @see https://github.com/multiformats/multibase
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-6
 * @module
 */

import { base36, base58btc } from 'iso-base/base-x'
import { base32lower } from 'iso-base/rfc4648'
import { UnixFSError } from './errors.ts'

/** Multibase prefix for RFC 4648 lowercase base32 without padding. */
export const BASE32_PREFIX = 'b'

/** Multibase prefix for lowercase base36 (`[0-9a-z]`). */
export const BASE36_PREFIX = 'k'

/** Multibase prefix for Bitcoin base58btc. */
export const BASE58BTC_PREFIX = 'z'

/** Supported multibase encoding names. */
export type MultibaseName = 'base32' | 'base36' | 'base58btc'

/**
 * Encode `bytes` as RFC 4648 lowercase base32 without padding or multibase
 * prefix.
 *
 * @param bytes - Input bytes to encode.
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-6
 */
export function encodeBase32(bytes: Uint8Array): string {
  return base32lower.encode(bytes)
}

/**
 * Decode canonical unpadded RFC 4648 lowercase base32 (`a-z`, `2-7`) without a
 * multibase prefix. Rejects padding (`=`), uppercase letters, invalid
 * characters, superfluous trailing characters, and non-zero trailing pad bits.
 *
 * @param text - Base32-encoded string without a multibase prefix.
 * @throws {UnixFSError} `invalid-multibase` if `text` is not canonical lowercase unpadded base32.
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-6
 */
export function decodeBase32(text: string): Uint8Array {
  try {
    return base32lower.decode(text)
  } catch (error) {
    throw new UnixFSError('invalid-multibase', 'Invalid base32 encoding', {
      cause: error,
    })
  }
}

/**
 * Encode `bytes` as lowercase base36 (`0-9`, `a-z`) without a multibase
 * prefix, preserving each leading `0x00` byte as `'0'`.
 *
 * @param bytes - Input bytes to encode.
 * @see https://github.com/multiformats/multibase
 */
export function encodeBase36(bytes: Uint8Array): string {
  return base36.encode(bytes)
}

/**
 * Decode lowercase base36 (`0-9`, `a-z`) without a multibase prefix,
 * preserving each leading `'0'` character as a `0x00` byte.
 *
 * @param text - Base36-encoded string without a multibase prefix.
 * @throws {UnixFSError} `invalid-multibase` if `text` contains any character outside `[0-9a-z]`.
 * @see https://github.com/multiformats/multibase
 */
export function decodeBase36(text: string): Uint8Array {
  try {
    return base36.decode(text)
  } catch (error) {
    throw new UnixFSError('invalid-multibase', 'Invalid base36 encoding', {
      cause: error,
    })
  }
}

/**
 * Encode `bytes` as Bitcoin base58btc without a multibase prefix, preserving
 * each leading `0x00` byte as `'1'`.
 *
 * @param bytes - Input bytes to encode.
 * @see https://github.com/multiformats/multibase
 */
export function encodeBase58(bytes: Uint8Array): string {
  return base58btc.encode(bytes)
}

/**
 * Decode Bitcoin base58btc without a multibase prefix, preserving each leading
 * `'1'` character as a `0x00` byte.
 *
 * @param text - Base58btc-encoded string without a multibase prefix.
 * @throws {UnixFSError} `invalid-multibase` if `text` contains any character outside the base58btc alphabet.
 * @see https://github.com/multiformats/multibase
 */
export function decodeBase58(text: string): Uint8Array {
  try {
    return base58btc.decode(text)
  } catch (error) {
    throw new UnixFSError('invalid-multibase', 'Invalid base58btc encoding', {
      cause: error,
    })
  }
}

/**
 * Encode `bytes` with its multibase prefix (`b` for base32, `k` for base36,
 * or `z` for base58btc).
 *
 * @param bytes - Input bytes to encode.
 * @param base - Multibase encoding (defaults to `'base32'`).
 * @see https://github.com/multiformats/multibase
 */
export function encodeMultibase(
  bytes: Uint8Array,
  base: MultibaseName = 'base32'
): string {
  switch (base) {
    case 'base32':
      return `${BASE32_PREFIX}${encodeBase32(bytes)}`
    case 'base36':
      return `${BASE36_PREFIX}${encodeBase36(bytes)}`
    case 'base58btc':
      return `${BASE58BTC_PREFIX}${encodeBase58(bytes)}`
  }
}

/**
 * Decode a multibase-prefixed string (`b` base32, `k` base36, or `z`
 * base58btc), returning both the matched encoding name and decoded bytes.
 *
 * @param text - Multibase-prefixed string.
 * @throws {UnixFSError} `invalid-multibase` if `text` is empty, uses an unsupported prefix, or contains malformed data.
 * @see https://github.com/multiformats/multibase
 */
export function decodeMultibase(text: string): {
  base: MultibaseName
  bytes: Uint8Array
} {
  if (text.length === 0) {
    throw new UnixFSError(
      'invalid-multibase',
      'Multibase string cannot be empty'
    )
  }
  const prefix = text[0]
  const payload = text.slice(1)
  switch (prefix) {
    case BASE32_PREFIX:
      return { base: 'base32', bytes: decodeBase32(payload) }
    case BASE36_PREFIX:
      return { base: 'base36', bytes: decodeBase36(payload) }
    case BASE58BTC_PREFIX:
      return { base: 'base58btc', bytes: decodeBase58(payload) }
    default:
      throw new UnixFSError(
        'invalid-multibase',
        `Unsupported multibase prefix ${JSON.stringify(prefix)}`
      )
  }
}
