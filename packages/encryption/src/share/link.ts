/**
 * Share link grammar: formatting and parsing `#v1/` links. Imports only
 * `@filecoin-project/unixfs/cid` and zero-dependency helpers — no `viem`,
 * Keysmith, FEE, `@noble/*`, or `cborg`.
 *
 * @see https://github.com/FilOzone/filecoin-encryption-viewer/blob/main/src/fragment.ts
 * @module
 */

import {
  type Cid,
  type CidInput,
  decodeCid,
  parseCid,
  toCidBytes,
  toCidV1,
} from '@filecoin-project/unixfs/cid'
import type { Hex } from 'viem'
import { toBase64url } from '../internal/bytes.ts'
import { ShareLinkError } from '../internal/error-classes.ts'
import {
  ACCESS_KEY_PREFIX,
  GRANT_PREFIX,
  normalizeViewerUrl,
  SHARE_FRAGMENT_PREFIX,
} from '../utils.ts'
import {
  accessKeyText,
  decodeCanonicalBase64url,
  parseAccessKey,
} from './access-key.ts'

/** `open`: the link alone opens the upload. `restricted`: the link also needs its Access key. */
export type ShareMode = 'open' | 'restricted'

/** A parsed share link. */
export interface ParsedShare {
  /** The encrypted root CID: the outer CAR's root. */
  rootCid: Cid
  /** A Keysmith piece Grant or Delivery, as CBOR. */
  payload: Uint8Array
  /** T's private key, when the link carries it (an open link). Absent from a restricted link. */
  accessKey?: Hex
}

/** The most characters of `d`, as the viewer reads it. */
const MAX_PAYLOAD_CHARS = 8192

/** The share link fragment, exactly as {@link formatShareLink} writes it. */
const FRAGMENT =
  /^v1\/(b[a-z2-7]{20,120})&d=([A-Za-z0-9_-]{1,8192})(?:&k=(fak1_[A-Za-z0-9_-]{43}))?$/

/**
 * `<viewer>#v1/<rootCid>&d=<payload>`, then `&k=` for an open link. `viewer`
 * is validated and normalized with {@link normalizeViewerUrl} (dropping any
 * existing fragment). The root is written as CIDv1 in base32, the only form
 * {@link parseShareLink} and the viewer read, so a CIDv0 root works too.
 *
 * @param viewer - The viewer's URL (`https:`, or `http:` on loopback).
 * @param rootCid - The encrypted root CID.
 * @param payload - The piece Grant's CBOR.
 * @param accessKey - T's private key, for an open link.
 * @throws {ShareLinkError} `bad-viewer-url` for an unsafe or malformed viewer URL; `bad-part` when the link would be one the viewer can't read: an empty payload, a payload over 8,192 characters, or a root CID too long; `wrong-access-key` for an Access key that isn't `0x` and 64 hex digits of a valid secp256k1 key.
 */
export function formatShareLink(
  viewer: string,
  rootCid: CidInput,
  payload: Uint8Array,
  accessKey?: Hex
): string {
  const base = normalizeViewerUrl(viewer)
  if (payload.length === 0)
    throw new ShareLinkError('bad-part', 'The share payload is empty')
  const v1Root = toCidV1(decodeCid(toCidBytes(rootCid))).toString()
  let fragment = `${SHARE_FRAGMENT_PREFIX}${v1Root}&d=${toBase64url(payload)}`
  if (accessKey != null) {
    // accessKeyText runs the checks a reader runs: 32 bytes, and a valid secp256k1 key.
    fragment += `&k=${accessKeyText(accessKey)}`
  }
  // Every link this writes must parse: here and in the viewer.
  if (!FRAGMENT.test(fragment)) {
    throw new ShareLinkError(
      'bad-part',
      `The share can't be written as a link the viewer reads: its payload is over ${MAX_PAYLOAD_CHARS} characters, or its root CID is too long`
    )
  }
  return `${base}#${fragment}`
}

/**
 * Read a share link, refusing an Access key or a Grant pasted in its place.
 * Whitespace is removed first. The fragment must be exactly what
 * {@link formatShareLink} writes: `v1/`, a base32 CID, `d=`, then `k=` for an
 * open link, in that order, each value canonical base64url, `d` at most
 * 8,192 characters, and `k` a valid secp256k1 private key.
 *
 * @param text - The link as pasted.
 * @throws {ShareLinkError} `access-key-pasted`, `grant-pasted`, `not-a-share-link`, `bad-cid`, `incomplete`, `bad-part`, or an Access key code. Messages never echo the link.
 */
export function parseShareLink(text: string): ParsedShare {
  const clean = text.replace(/\s+/g, '')
  if (clean.startsWith(ACCESS_KEY_PREFIX)) {
    throw new ShareLinkError(
      'access-key-pasted',
      'That is an Access key, not a share link'
    )
  }
  if (clean.startsWith(GRANT_PREFIX)) {
    throw new ShareLinkError(
      'grant-pasted',
      'That is a group key Grant (fgr1_…), not a share link'
    )
  }
  const fragment = clean.slice(clean.indexOf('#') + 1)
  if (!clean.includes('#') || !fragment.startsWith(SHARE_FRAGMENT_PREFIX)) {
    throw new ShareLinkError(
      'not-a-share-link',
      'Not a v1 share link: expected <viewer>#v1/<CID>&d=…'
    )
  }
  const match = FRAGMENT.exec(fragment)
  if (match == null) {
    const [cidText, ...rest] = fragment
      .slice(SHARE_FRAGMENT_PREFIX.length)
      .split('&')
    if (!/^b[a-z2-7]{20,120}$/.test(cidText ?? '')) {
      throw new ShareLinkError(
        'bad-cid',
        'The share link names no valid CID; copy it again'
      )
    }
    if (!rest.some((part) => part.startsWith('d=') && part !== 'd=')) {
      throw new ShareLinkError(
        'incomplete',
        'The share link is incomplete (no share in it); copy it again'
      )
    }
    throw new ShareLinkError(
      'bad-part',
      // Never echo the part: with its `=` lost, an Access key reads as a part's name.
      `The share link has an unexpected, repeated, or damaged part, or a share over ${MAX_PAYLOAD_CHARS} characters; copy it again`
    )
  }
  const [, cidText, d, k] = match
  let rootCid: Cid
  try {
    rootCid = parseCid(cidText ?? '')
  } catch {
    throw new ShareLinkError(
      'bad-cid',
      'The share link names no valid CID; copy it again'
    )
  }
  return {
    rootCid,
    payload: decodeCanonicalBase64url(d ?? '', 'The share'),
    ...(k != null && { accessKey: parseAccessKey(k) }),
  }
}

/**
 * T's private key for a parsed share: from the link, else the Access key sent
 * with it.
 *
 * @param share - The parsed link.
 * @param accessKey - The Access key, for a restricted link.
 * @throws {ShareLinkError} `needs-access-key` for a restricted link without one.
 */
export function shareKey(
  share: ParsedShare,
  accessKey: string | undefined
): Hex {
  if (share.accessKey != null) return share.accessKey
  if (accessKey == null)
    throw new ShareLinkError(
      'needs-access-key',
      'This share link needs its Access key (fak1_…)'
    )
  return parseAccessKey(accessKey)
}
