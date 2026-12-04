/**
 * What the page and the service worker say to each other: the reserved
 * paths, the JSON shapes, and the messages that carry decrypted bytes.
 *
 * @module
 */

import type { RetrievalCode } from '../ipfs/errors.ts'
import type { Stat, TreeEntry } from '../ipfs/gateway.ts'
import type { PieceStatus } from '../piece/piece.ts'

export type { PieceStatus, Stat, TreeEntry }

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

/**
 * `GET /_fp/api/piece` on a piece's origin answers with a {@link PieceReply}:
 * how far the download and the check of the piece are. The first request
 * starts the load, with the `network` and `provider` of the piece's link.
 */
export const PIECE_PATH = '/_fp/api/piece'
/** `GET /_fp/piece` on a piece's origin is the checked piece itself, as a download. */
export const PIECE_RAW_PATH = '/_fp/piece'

/**
 * `GET /_fp/api/providers` answers with a {@link ProvidersReply}: where the
 * service worker fetches this origin's content from.
 */
export const PROVIDERS_PATH = '/_fp/api/providers'
/** The query parameter that also asks whether the routers list the root of a piece's CAR. A share's page leaves it out, so the root of a share reaches no router. */
export const PROVIDERS_ROOT_PARAM = 'root'

/** The answer of {@link PROVIDERS_PATH}. */
export interface ProvidersReply {
  /** The provider origins, in the order the worker asks them. */
  providers: {
    origin: string
    /** Set for a gateway no router listed for this content, asked after every listed provider. */
    fallback?: true
  }[]
  /** Set on a piece's origin, when asked with {@link PROVIDERS_ROOT_PARAM}, for a CAR whose root a router lists, so the root's own origin can open it too. */
  rootListed?: true
}

/** A failure, as the service worker reports it. */
export interface ApiError {
  code: RetrievalCode | 'failed'
  message: string
  /** For a piece that is not downloaded here: a provider's own link to it, which nothing checks. */
  direct?: string
}

/** The answer of {@link PIECE_PATH}. */
export interface PieceReply {
  /** The PieceCID v2 of this origin. */
  piece: string
  status: PieceStatus
}

/**
 * The answer of {@link STAT_PATH}. For a path that names nothing, the site's
 * `_redirects` file may answer instead: with the file a rule serves in its
 * place, and the rule's status when it is not 200, or with a URL to go to.
 */
export type StatReply =
  | { stat: Stat; status?: number }
  | { redirect: string }
  | { error: ApiError }

/** One line of {@link TREE_PATH}. */
export type TreeLine =
  | { entries: TreeEntry[] }
  | { error: ApiError }
  | { done: true; truncated: boolean }

/**
 * Where a share link opens on a content origin. The path is reserved, so the
 * shell answers it whatever the root holds. At `/`, a root folder with an
 * `index.html` beside the envelope would get that page, and its script
 * could read the key in the fragment before the shell removes it.
 */
export const SHARE_PATH = '/_fp/share'

/**
 * The name an upload made as a folder gives its envelope. It is
 * `ENCRYPTED_FILE_NAME` of `@filecoin-project/encryption`, repeated here so
 * that the shell and the service worker do not load that package.
 */
export const ENVELOPE_NAME = 'encrypted.fee'

/** Page to service worker: gateways found before the worker started. */
export interface ProvidersMessage {
  type: 'fp-providers'
  cid: string
  origins: string[]
  /** Set when a router answered in full, so an empty list means that no gateway is listed. */
  complete?: boolean
}

/**
 * Service worker to page: which share sessions does this page hold? The
 * page answers on `port` with a list of session ids. The worker then sends
 * a session's reads to that page alone, so no other page on the origin
 * learns the session's id or can answer in its place.
 */
export interface SessionsRequest {
  type: 'fp-sessions'
  port: MessagePort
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
  /** The request's query, such as `?a=1`, which a rule of the share's `_redirects` keeps. */
  search: string
  port: MessagePort
}

/** The first answer to a {@link ReadRequest}. */
export type ReadHead =
  | {
      ok: true
      type: string
      size: number
      start: number
      end: number
      /** Whether a range picked the bytes. */
      partial: boolean
      /** Whether the path named a folder, and the file is its `index.html`. */
      directory?: boolean
      /** The status of a file that a rule of the share's `_redirects` serves in place of a missing path, when it is not 200. */
      status?: number
    }
  | {
      ok: false
      status: number
      message: string
      /** For a 416, the file's size. */
      size?: number
      /** For a redirect, where to: a path under this share's session. */
      location?: string
    }

/** One piece of a decrypted file, or its end. */
export type ReadChunk =
  | { bytes: Uint8Array }
  | { done: true }
  | { error: string }
