/**
 * One reading of a path for every place that has one: a URL, and a DNSLink
 * record. Both name UnixFS links, and a link name holds no slash.
 *
 * @module
 */

/**
 * A URL path with its percent-encoding decoded. A path that is not valid
 * percent-encoding is decoded segment by segment, and a segment that does
 * not decode is kept as it is written.
 *
 * @param pathname - `URL.pathname`, or the path of a DNSLink record.
 */
export function canonicalPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
      .split('/')
      .map((segment) => {
        try {
          return decodeURIComponent(segment)
        } catch {
          return segment
        }
      })
      .join('/')
  }
}

/** A path that names nothing under the root: its `..` segments climb above it. */
export class PathError extends Error {
  override readonly name = 'PathError'

  constructor() {
    super('This path leaves the root')
  }
}

/**
 * Split a path into decoded segments. The path is decoded once, and split
 * after that, so an encoded slash (`%2F`) separates segments like a written
 * one. Empty segments are dropped, `.` is dropped, and `..` removes the
 * segment before it, also when the dots arrive behind an encoded slash.
 *
 * A browser resolves the `..` of a URL before it sends the request, so one
 * that climbs above the root reaches this function only behind an encoded
 * slash, in a query value, or in a DNSLink record.
 *
 * @see https://specs.ipfs.tech/http-gateways/path-gateway/#path-parameters
 * @see https://specs.ipfs.tech/unixfs/#relative-path-components
 * @see https://www.rfc-editor.org/rfc/rfc3986#section-5.2.4
 *
 * @param pathname - `URL.pathname`, or the path of a DNSLink record.
 * @throws {PathError} When a `..` has no segment before it to remove.
 */
export function pathSegments(pathname: string): string[] {
  const out: string[] = []
  for (const segment of canonicalPath(pathname).split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (out.length === 0) throw new PathError()
      out.pop()
    } else out.push(segment)
  }
  return out
}
