/**
 * What the page and the service worker say to each other: the reserved
 * paths, the JSON shapes, and the messages that carry decrypted bytes.
 *
 * @module
 */

import type { RetrievalCode } from '../ipfs/errors.ts'
import type { Stat, TreeEntry } from '../ipfs/gateway.ts'

export type { Stat, TreeEntry }

/** The service worker's script. Its scope is the whole origin. */
export const SW_PATH = '/_fp/sw.js'
/** `GET /_fp/api/stat?path=/a/b` answers with a {@link StatReply}. */
export const STAT_PATH = '/_fp/api/stat'
/** `GET /_fp/api/tree?path=/a` streams one JSON {@link TreeLine} per line. */
export const TREE_PATH = '/_fp/api/tree'
/** A navigation under this prefix always gets the file browser, even for a web page. */
export const BROWSE_PREFIX = '/_fp/browse'
/** `/_fp/enc/{session}/{path}` is a decrypted file, served by the page that holds the key. */
export const ENCRYPTED_PREFIX = '/_fp/enc/'
/** The built assets. Their names carry a content hash. */
export const ASSETS_PREFIX = '/_fp/assets/'

/** A failure, as the service worker reports it. */
export interface ApiError {
  code: RetrievalCode | 'failed'
  message: string
}

/** The answer of {@link STAT_PATH}. */
export type StatReply = { stat: Stat } | { error: ApiError }

/** One line of {@link TREE_PATH}. */
export type TreeLine =
  | { entries: TreeEntry[] }
  | { error: ApiError }
  | { done: true; truncated: boolean }

/** Page to service worker: gateways found before the worker started. */
export interface ProvidersMessage {
  type: 'fp-providers'
  cid: string
  origins: string[]
  /** What this origin's DNSLink name points at, when the page resolved it first. */
  link?: { path: string[]; ttl: number }
}

/**
 * Service worker to page: read a decrypted file. The page answers on `port`
 * with one {@link ReadHead}, then one {@link ReadChunk} for each `'pull'` the
 * worker posts. The worker posts `'cancel'` when the browser stops reading.
 */
export interface ReadRequest {
  type: 'fp-read'
  session: string
  /** The path inside the archive, as decoded segments. */
  path: string[]
  /** The request's `Range` header. */
  range: string | null
  port: MessagePort
}

/** The first answer to a {@link ReadRequest}. */
export type ReadHead =
  | { ok: true; type: string; size: number; start: number; end: number }
  | { ok: false; status: number; message: string }

/** One piece of a decrypted file, or its end. */
export type ReadChunk =
  | { bytes: Uint8Array }
  | { done: true }
  | { error: string }
