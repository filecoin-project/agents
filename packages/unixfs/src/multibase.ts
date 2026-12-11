/**
 * Zero-dependency strict multibase codecs for base32 (RFC 4648 lowercase,
 * unpadded), base36 (`[0-9a-z]`), and base58btc.
 *
 * @see https://github.com/multiformats/multibase
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-6
 * @module
 */

import { UnixFSError } from './errors.ts'

/** Multibase prefix for RFC 4648 lowercase base32 without padding. */
export const BASE32_PREFIX = 'b'

/** Multibase prefix for lowercase base36 (`[0-9a-z]`). */
export const BASE36_PREFIX = 'k'

/** Multibase prefix for Bitcoin base58btc. */
export const BASE58BTC_PREFIX = 'z'

/** Supported multibase encoding names. */
export type MultibaseName = 'base32' | 'base36' | 'base58btc'

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const BASE36_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function buildLookupTable(alphabet: string): Uint8Array {
  const table = new Uint8Array(128).fill(255)
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i
  }
  return table
}

const BASE32_TABLE = buildLookupTable(BASE32_ALPHABET)
const BASE36_TABLE = buildLookupTable(BASE36_ALPHABET)
const BASE58_TABLE = buildLookupTable(BASE58_ALPHABET)

/**
 * Encode `bytes` as RFC 4648 lowercase base32 without padding or multibase
 * prefix.
 *
 * @param bytes - Input bytes to encode.
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-6
 */
export function encodeBase32(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  let out = ''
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
  if (text.length === 0) return new Uint8Array(0)
  const out = new Uint8Array((text.length * 5) >>> 3)
  let bits = 0
  let value = 0
  let written = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code > 127) {
      throw new UnixFSError(
        'invalid-multibase',
        `Invalid base32 character at index ${i}`
      )
    }
    const digit = BASE32_TABLE[code] as number
    if (digit === 255) {
      throw new UnixFSError(
        'invalid-multibase',
        `Invalid base32 character at index ${i}`
      )
    }
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out[written++] = (value >>> bits) & 0xff
      value &= (1 << bits) - 1
    }
  }
  if (bits >= 5 || value !== 0) {
    throw new UnixFSError('invalid-multibase', 'Non-canonical base32 encoding')
  }
  return out
}

function encodeBaseX(bytes: Uint8Array, alphabet: string): string {
  if (bytes.length === 0) return ''
  const base = alphabet.length
  const leader = alphabet[0] as string
  let zeros = 0
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++
  const digits: number[] = []
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] as number
    for (let j = 0; j < digits.length; j++) {
      carry += (digits[j] as number) << 8
      digits[j] = carry % base
      carry = Math.floor(carry / base)
    }
    while (carry > 0) {
      digits.push(carry % base)
      carry = Math.floor(carry / base)
    }
  }
  let out = leader.repeat(zeros)
  for (let i = digits.length - 1; i >= 0; i--) {
    out += alphabet[digits[i] as number]
  }
  return out
}

function decodeBaseX(
  text: string,
  table: Uint8Array,
  base: number,
  leader: string,
  name: string
): Uint8Array {
  if (text.length === 0) return new Uint8Array(0)
  let zeros = 0
  while (zeros < text.length && text[zeros] === leader) zeros++
  const bytes: number[] = []
  for (let i = zeros; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code > 127) {
      throw new UnixFSError(
        'invalid-multibase',
        `Invalid ${name} character at index ${i}`
      )
    }
    const digit = table[code] as number
    if (digit === 255) {
      throw new UnixFSError(
        'invalid-multibase',
        `Invalid ${name} character at index ${i}`
      )
    }
    let carry = digit
    for (let j = 0; j < bytes.length; j++) {
      carry += (bytes[j] as number) * base
      bytes[j] = carry & 0xff
      carry >>>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>>= 8
    }
  }
  const out = new Uint8Array(zeros + bytes.length)
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + i] = bytes[bytes.length - 1 - i] as number
  }
  return out
}

/**
 * Encode `bytes` as lowercase base36 (`0-9`, `a-z`) without a multibase
 * prefix, preserving each leading `0x00` byte as `'0'`.
 *
 * @param bytes - Input bytes to encode.
 * @see https://github.com/multiformats/multibase
 */
export function encodeBase36(bytes: Uint8Array): string {
  return encodeBaseX(bytes, BASE36_ALPHABET)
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
  return decodeBaseX(text, BASE36_TABLE, 36, '0', 'base36')
}

/**
 * Encode `bytes` as Bitcoin base58btc without a multibase prefix, preserving
 * each leading `0x00` byte as `'1'`.
 *
 * @param bytes - Input bytes to encode.
 * @see https://github.com/multiformats/multibase
 */
export function encodeBase58(bytes: Uint8Array): string {
  return encodeBaseX(bytes, BASE58_ALPHABET)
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
  return decodeBaseX(text, BASE58_TABLE, 58, '1', 'base58btc')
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
