/**
 * The retrieval errors. Each has a stable `code` that the service worker
 * turns into an HTTP status and the page turns into a message.
 *
 * @module
 */

/** Why a retrieval failed. */
export type RetrievalCode =
  /** No router listed a provider that a browser can fetch from. */
  | 'no-providers'
  /** Every provider failed to return a block. */
  | 'unavailable'
  /** The path names nothing under the root. */
  | 'not-found'
  /** A block did not match its CID, on every provider. */
  | 'bad-block'
  /** The content uses a codec, hash, or UnixFS type this gateway cannot read. */
  | 'unsupported'
  /** The requested byte range starts past the end of the file. */
  | 'bad-range'
  /** A DNSLink name has no record that points at a CID. */
  | 'no-dnslink'
  /** No index and no router lists a storage provider for a piece. */
  | 'no-piece'
  /** A piece did not match its PieceCID, on every provider that sent it. */
  | 'bad-piece'
  /** A piece is larger than the gateway downloads and checks. */
  | 'too-large'
  /** The browser has no room to keep a piece while it is checked. */
  | 'no-space'
  /** The site's `_redirects` file cannot be read. */
  | 'bad-redirects'

/** A failed retrieval. */
export class RetrievalError extends Error {
  override readonly name = 'RetrievalError'
  /** The stable code. */
  readonly code: RetrievalCode
  /** For `bad-range`, the file's size, which a 416 reports in `Content-Range`. */
  size?: number
  /** For a piece that is not downloaded here: a provider's own link to it, which nothing checks. */
  direct?: string

  /**
   * @param code - The stable code.
   * @param message - What failed, safe to show.
   * @param options - The cause, when another error led here.
   */
  constructor(code: RetrievalCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** The HTTP status for each code. */
export const STATUS: Record<RetrievalCode, number> = {
  'no-providers': 502,
  unavailable: 504,
  'not-found': 404,
  'bad-block': 502,
  unsupported: 501,
  'bad-range': 416,
  'no-dnslink': 404,
  'no-piece': 404,
  'bad-piece': 502,
  'too-large': 413,
  'no-space': 507,
  'bad-redirects': 500,
}
