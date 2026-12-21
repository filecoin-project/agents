/**
 * Zero-dependency utility functions and constants for Filecoin encrypted
 * uploads and share links. Imports no `viem`, Keysmith, FEE, or Node modules,
 * so CLI command definitions and lightweight callers can import
 * `@filecoin-project/encryption/utils` without pulling in crypto dependencies.
 *
 * @module
 */

import { ENCRYPTED_FILE_NAME } from './internal/constants.ts'
import { ShareLinkError } from './internal/error-classes.ts'
import {
  ACCESS_KEY_PREFIX,
  GRANT_PREFIX,
  SHARE_FRAGMENT_PREFIX,
} from './internal/prefixes.ts'

export {
  ACCESS_KEY_PREFIX,
  ENCRYPTED_FILE_NAME,
  GRANT_PREFIX,
  SHARE_FRAGMENT_PREFIX,
}

/** The default share link viewer (`https://filecoin.page/`). */
export const FILECOIN_VIEWER_URL = 'https://filecoin.page/'

/** Error message used when a viewer URL is rejected by {@link isSafeViewerUrl}. */
export const BAD_VIEWER_URL_MESSAGE =
  'Viewer URL must be a valid https: URL (http: is allowed only for localhost, *.localhost, 127.0.0.1, or [::1])'

/** Loopback IP literals allowed over plain `http:` for local viewer development. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]'])

/** RFC 6761 loopback domain names (`localhost` and `*.localhost`). */
const LOCALHOST_NAME = /^(?:[a-z0-9-]+\.)*localhost$/

/**
 * Whether `hostname` is a loopback host (`localhost`, `*.localhost`,
 * `127.0.0.1`, or `[::1]`).
 */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  return LOOPBACK_HOSTS.has(normalized) || LOCALHOST_NAME.test(normalized)
}

/**
 * Validate and normalize a share link viewer URL: must be `https:` (or `http:`
 * on loopback `localhost`, `*.localhost`, `127.0.0.1`, or `[::1]`). Strips any
 * existing fragment and percent-encodes spaces or unsafe path characters via
 * `URL`.
 *
 * @param viewer - The viewer's URL.
 * @throws {ShareLinkError} `bad-viewer-url` when `viewer` is not a valid safe URL.
 */
export function normalizeViewerUrl(viewer: string): string {
  let parsed: URL
  try {
    parsed = new URL(viewer)
  } catch {
    throw new ShareLinkError('bad-viewer-url', BAD_VIEWER_URL_MESSAGE)
  }
  const safe =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  if (!safe) {
    throw new ShareLinkError('bad-viewer-url', BAD_VIEWER_URL_MESSAGE)
  }
  parsed.hash = ''
  return parsed.href
}

/**
 * Whether `viewer` is a valid share link viewer URL (`https:`, or `http:` on
 * loopback `localhost`, `*.localhost`, `127.0.0.1`, or `[::1]`).
 */
export function isSafeViewerUrl(viewer: string): boolean {
  try {
    normalizeViewerUrl(viewer)
    return true
  } catch {
    return false
  }
}

/**
 * Whether `text` looks like a `#v1/` share link, a URL, or a pasted Access key
 * or Grant rather than a CID or resource ref. Callers that accept both CIDs
 * and share links can check this before CID lookups so malformed links and
 * pasted credentials go through `parseShareLink` without echoing.
 */
export function looksLikeShareLink(text: string): boolean {
  const clean = text.replace(/\s+/g, '')
  return (
    clean.includes('#') ||
    clean.includes('://') ||
    clean.includes(ACCESS_KEY_PREFIX) ||
    clean.includes(GRANT_PREFIX) ||
    clean.includes('&d=') ||
    clean.includes('&k=')
  )
}
