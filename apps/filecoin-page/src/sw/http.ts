/**
 * Shared HTTP response, error, and gateway-read helpers for the service worker.
 *
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs/cid'
import { RetrievalError, STATUS } from '../ipfs/errors.ts'
import type { Gateway, OpenFile } from '../ipfs/gateway.ts'
import {
  asksDownload,
  PathError,
  pathSegments,
  type Site,
} from '../shared/address.ts'
import { contentTypeHeader } from '../shared/media.ts'
import type { ApiError, Stat } from '../shared/protocol.ts'
import { parseRange } from '../shared/range.ts'

/** The content of this origin: a root CID, and the path under it that is the site's root. */
export interface Root {
  cid: Cid
  base: readonly string[]
}

/** An opened file whose body may be omitted for a `HEAD` response. */
export type FileBody = Omit<OpenFile, 'body'> & {
  body: ReadableStream<Uint8Array> | null
}

/** The code and message of any error, in the shape the page reads. */
export function apiError(error: unknown): ApiError {
  if (error instanceof RetrievalError)
    return { code: error.code, message: error.message }
  if (error instanceof PathError)
    return { code: 'not-found', message: error.message }
  return { code: 'failed', message: 'The request failed' }
}

/** The HTTP status code for a gateway or path error. */
export const statusOf = (error: unknown): number =>
  error instanceof RetrievalError
    ? STATUS[error.code]
    : error instanceof PathError
      ? 400
      : 500

/** Build a non-cacheable JSON response. */
export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })

/** Whether a failure says that the path names nothing, the one failure a `_redirects` rule can answer. */
export const namesNothing = (error: unknown): boolean =>
  error instanceof RetrievalError && error.code === 'not-found'

/** The response of a request that failed: the error's status and message. */
export function failure(error: unknown): Response {
  const headers = new Headers()
  if (error instanceof RetrievalError && error.size != null)
    headers.set('content-range', `bytes */${error.size}`)
  return new Response(apiError(error).message, {
    status: statusOf(error),
    headers,
  })
}

/**
 * A `Content-Disposition` header that saves a file under a name. The name
 * is sent twice: as `filename*`, percent-encoded UTF-8, and as an ASCII
 * `filename` for a client that does not read the first.
 *
 * @see https://www.rfc-editor.org/rfc/rfc8187#section-3.2.1
 * @see https://www.rfc-editor.org/rfc/rfc6266#section-4.3
 *
 * @param name - The file name, in any characters.
 */
export function attachment(name: string): string {
  // `encodeURIComponent` leaves these five as they are, and RFC 8187 does not allow them unencoded.
  const encoded = encodeURIComponent(name).replace(
    /['()*!]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
  // A quoted string can hold neither a quote nor a backslash without an escape, so both become `_`.
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * The response of an opened file: 200, or 206 for a range.
 *
 * @param file - The file metadata, range bounds, and optional body stream.
 * @param request - The incoming request (`HEAD` sends no body).
 * @param url - The parsed request URL.
 * @param site - What this origin serves, for caching and `X-Ipfs-Path`.
 * @param status - The status of a whole file, such as a `_redirects` rule's 404.
 */
export function fileResponse(
  file: FileBody,
  request: Request,
  url: URL,
  site: Site | undefined,
  status = 200
): Response {
  const { stat: info, start, end, partial } = file
  const headers = new Headers({
    'content-type': contentTypeHeader(info.type ?? 'application/octet-stream'),
    'content-length': String(end - start),
    'accept-ranges': 'bytes',
    // The bytes under a CID never change. A DNSLink name can point at new content at any time.
    'cache-control':
      site?.kind === 'dnslink'
        ? 'no-cache'
        : 'public, max-age=29030400, immutable',
    etag: `"${info.cid}"`,
  })
  if (site?.kind === 'cid' || site?.kind === 'dnslink')
    headers.set(
      'x-ipfs-path',
      `${site.kind === 'dnslink' ? `/ipns/${site.domain}` : `/ipfs/${site.cid}`}${url.pathname === '/' ? '' : url.pathname}`
    )
  if (partial)
    headers.set('content-range', `bytes ${start}-${end - 1}/${info.size}`)
  if (asksDownload(url)) {
    // An empty `?filename=` names nothing, so the path's last segment is used.
    const name =
      url.searchParams.get('filename') ||
      pathSegments(url.pathname).at(-1) ||
      info.cid
    headers.set('content-disposition', attachment(name))
  }
  if (request.method === 'HEAD') {
    void file.body?.cancel()
    return new Response(null, { status: partial ? 206 : status, headers })
  }
  return new Response(file.body, { status: partial ? 206 : status, headers })
}

/**
 * Describe a path as a file, descending into its `index.html` when `index` is
 * set and the path names a directory with one. Returns `undefined` when the
 * path names a directory that cannot be served as a file.
 *
 * @throws {RetrievalError} `unsupported` when a directory's `index.html` is not a file.
 */
export async function statFile(
  gateway: Gateway,
  cid: Cid,
  segments: readonly string[],
  index: boolean,
  signal?: AbortSignal
): Promise<Stat | undefined> {
  const info = await gateway.stat(cid, segments, signal)
  if (info.kind === 'file') return info
  if (!index || info.index !== true) return undefined
  const entry = await gateway.stat(cid, [...segments, 'index.html'], signal)
  if (entry.kind !== 'file')
    throw new RetrievalError(
      'unsupported',
      'This directory has an index.html that is not a file'
    )
  return entry
}

/**
 * Open the file of a request, with its range. `HEAD` never gets here, so the
 * range is a `GET`'s. It applies only while `If-Range` names the file's
 * current ETag. On a DNSLink origin the name can point at a new release
 * between two requests, and a resumed download would otherwise join bytes of
 * two files.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-13.1.5
 */
export async function openRanged(
  gateway: Gateway,
  cid: Cid,
  segments: readonly string[],
  request: Request
): ReturnType<Gateway['open']> {
  const { signal } = request
  const range = parseRange(request.headers.get('range'))
  const ifRange = request.headers.get('if-range')
  if (range == null || ifRange == null)
    return await gateway.open(cid, segments, { range, index: true, signal })
  // The ETag is read with the metadata alone, so the file is opened once.
  const info = await statFile(gateway, cid, segments, true, signal)
  return await gateway.open(cid, segments, {
    range: info != null && ifRange === `"${info.cid}"` ? range : undefined,
    index: true,
    signal,
  })
}
