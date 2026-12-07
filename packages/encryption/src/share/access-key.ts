/**
 * Access key (`fak1_…`) formatting and parsing, plus canonical base64url
 * decoding for share link parts. Zero runtime external dependencies: validates
 * the 32-byte secp256k1 scalar with pure `BigInt` math.
 *
 * @module
 */

import type { Hex } from 'viem'
import {
  bytesToHex,
  fromBase64url,
  hexToBytes,
  isValidPrivateKey,
  toBase64url,
} from '../internal/bytes.ts'
import { ShareLinkError } from '../internal/error-classes.ts'
import {
  ACCESS_KEY_PREFIX,
  GRANT_PREFIX,
  SHARE_FRAGMENT_PREFIX,
} from '../internal/prefixes.ts'

/**
 * Base64url that encodes back to the same text: no stray bits in the last
 * character.
 *
 * @internal
 * @param text - Canonical unpadded base64url text.
 * @param what - Human label for the error message.
 */
export function decodeCanonicalBase64url(
  text: string,
  what: string
): Uint8Array {
  const decoded = fromBase64url(text)
  const bytes =
    decoded != null && toBase64url(decoded) === text ? decoded : null
  if (bytes == null)
    throw new ShareLinkError(
      'bad-part',
      `${what} is not base64url; copy the link again`
    )
  return bytes
}

/**
 * The text form of an Access key: `fak1_` and the base64url of the 32-byte
 * private key.
 *
 * @param key - T's private key.
 * @throws {ShareLinkError} `wrong-access-key` for a key {@link parseAccessKey} would refuse, naming no part of it.
 */
export function accessKeyText(key: Hex): string {
  if (!isValidPrivateKey(key))
    throw new ShareLinkError(
      'wrong-access-key',
      'The Access key is not a valid key: 0x and 64 hex digits, not zero'
    )
  return `${ACCESS_KEY_PREFIX}${toBase64url(hexToBytes(key))}`
}

/**
 * Read an Access key, refusing a Grant or a share link pasted in its place.
 *
 * @param text - The Access key as pasted.
 * @throws {ShareLinkError} Naming what the text is instead, or that it is incomplete.
 */
export function parseAccessKey(text: string): Hex {
  const clean = text.replace(/\s+/g, '')
  if (clean.startsWith(GRANT_PREFIX)) {
    throw new ShareLinkError(
      'grant-pasted',
      'That is a group key Grant (fgr1_…), not an Access key (fak1_…)'
    )
  }
  if (clean.includes(`#${SHARE_FRAGMENT_PREFIX}`)) {
    throw new ShareLinkError(
      'share-link-pasted',
      'That is a share link, not an Access key (fak1_…)'
    )
  }
  if (!clean.startsWith(ACCESS_KEY_PREFIX))
    throw new ShareLinkError(
      'not-an-access-key',
      'An Access key starts with fak1_'
    )
  const body = clean.slice(ACCESS_KEY_PREFIX.length)
  const bytes =
    body === ''
      ? new Uint8Array(0)
      : decodeCanonicalBase64url(body, 'The Access key')
  if (bytes.length !== 32)
    throw new ShareLinkError(
      'incomplete',
      'The Access key is incomplete; copy it again'
    )
  const key = bytesToHex(bytes)
  if (!isValidPrivateKey(key)) {
    throw new ShareLinkError(
      'wrong-access-key',
      'The Access key is not a valid key; copy it again'
    )
  }
  return key
}
