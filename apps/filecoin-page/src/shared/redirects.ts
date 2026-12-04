/**
 * The `_redirects` file of a stored site: its rules, read once, and what
 * they say about a path that names nothing. The service worker applies them
 * to stored sites, and the share page to decrypted ones.
 *
 * Rules follow the IPFS spec as Kubo's gateway applies it: they run only
 * for a path that names nothing, the first rule that matches wins, and a
 * rewrite is not matched again.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/
 * @module
 */

import { canonicalPath, pathSegments } from './path.ts'

/** The file's name, at the site's root. */
export const REDIRECTS_FILE = '_redirects'

/** The largest file the spec allows: 64 KiB. */
export const MAX_REDIRECTS_BYTES = 65_536

/** The statuses a rule may have. 200 is a rewrite, 3xx a redirect, and 4xx a page with that status. */
const STATUSES = new Set([200, 301, 302, 303, 307, 308, 404, 410, 451])

/** The schemes of a target that leaves the site. */
const SCHEMES = new Set(['http:', 'https:', 'ipfs:', 'ipns:'])

/** A status that sends the browser elsewhere. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308
/** A status that serves a file of the site in place of the missing path. */
export type ServeStatus = 200 | 404 | 410 | 451

/** One rule of the file. */
export interface RedirectRule {
  /** The pattern's decoded segments. `:name` matches one segment, and a last `*` matches the rest. */
  from: string[]
  /** Where the rule leads: a path in the site, or a URL. */
  to: string
  status: RedirectStatus | ServeStatus
  /** The line of the file, counted from 1. */
  line: number
}

/** A `_redirects` file that cannot be read. Its message names the line. */
export class RedirectsError extends Error {
  override readonly name = 'RedirectsError'
}

/** What the rules say about a missing path. */
export type RedirectMatch =
  | {
      kind: 'redirect'
      status: RedirectStatus
      /**
       * Where to: a path on this origin, starting with `/`, or a URL with
       * one of the schemes `http:`, `https:`, `ipfs:`, or `ipns:`. The
       * query of the request is in it.
       */
      location: string
    }
  | {
      kind: 'serve'
      status: ServeStatus
      /** The file to serve, as a percent-encoded path starting with `/`. */
      path: string
    }

/**
 * Read a `_redirects` file.
 *
 * @param bytes - The file.
 * @throws {RedirectsError} When the file is larger than 64 KiB, is not UTF-8, or has a line that is not a rule.
 */
export function parseRedirects(bytes: Uint8Array): RedirectRule[] {
  if (bytes.length > MAX_REDIRECTS_BYTES)
    throw new RedirectsError(
      `The file is ${bytes.length} bytes, and the limit is ${MAX_REDIRECTS_BYTES} (64 KiB)`
    )
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new RedirectsError('The file is not UTF-8 text')
  }
  const rules: RedirectRule[] = []
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const at = `Line ${index + 1}`
    const fields = line.split(/\s+/)
    if (fields.length < 2)
      throw new RedirectsError(`${at}: a rule needs a path and a target`)
    if (fields.length > 3)
      throw new RedirectsError(
        `${at}: a rule has at most three fields, from, to, and a status`
      )
    const [from = '', to = '', code] = fields
    const status = code == null ? 301 : parseStatus(code, at)
    if (!to.startsWith('/')) {
      let scheme: string
      try {
        scheme = new URL(to).protocol
      } catch {
        throw new RedirectsError(
          `${at}: the target must be a path that starts with / or a URL`
        )
      }
      if (!SCHEMES.has(scheme))
        throw new RedirectsError(
          `${at}: a URL target must use http, https, ipfs, or ipns`
        )
      if (status === 200 || status >= 400)
        throw new RedirectsError(
          `${at}: a rule with status ${status} serves a file of this site, so its target must be a path`
        )
    }
    rules.push({
      from: parseFrom(from, at),
      to,
      status: status as RedirectRule['status'],
      line: index + 1,
    })
  })
  return rules
}

/** Read a rule's status. */
function parseStatus(code: string, at: string): number {
  if (code.endsWith('!'))
    throw new RedirectsError(
      `${at}: forced rules (${code}) are not supported. A rule applies only to a path that names nothing`
    )
  const status = /^\d{3}$/.test(code) ? Number(code) : Number.NaN
  if (!STATUSES.has(status))
    throw new RedirectsError(
      `${at}: status ${code} is not allowed. Use 200, 301, 302, 303, 307, 308, 404, 410, or 451`
    )
  return status
}

/** Read a rule's pattern into decoded segments. */
function parseFrom(from: string, at: string): string[] {
  if (!from.startsWith('/'))
    throw new RedirectsError(`${at}: the path must start with /`)
  const segments = from.split('/').filter((segment) => segment !== '')
  const names = new Set<string>()
  segments.forEach((segment, index) => {
    if (
      segment.includes('*') &&
      (segment !== '*' || index < segments.length - 1)
    )
      throw new RedirectsError(
        `${at}: * may only stand alone at the end of the path, as in /docs/*`
      )
    const name = placeholder(segment)
    if (name == null) return
    if (name === 'splat')
      throw new RedirectsError(
        `${at}: :splat is the name of what * matches, so it cannot be a placeholder`
      )
    if (names.has(name))
      throw new RedirectsError(`${at}: the placeholder :${name} appears twice`)
    names.add(name)
  })
  return segments.map((segment) =>
    placeholder(segment) == null && segment !== '*'
      ? canonicalPath(segment)
      : segment
  )
}

/** The name of a `:name` segment, or `undefined` for any other segment. */
const placeholder = (segment: string): string | undefined =>
  /^:(\w+)$/.exec(segment)?.[1]

/** A decoded segment, encoded for a URL path. */
const encodeSegment = (segment: string): string => encodeURIComponent(segment)

/**
 * Find the first rule that matches a path, and say where it leads.
 *
 * @param rules - The file's rules.
 * @param segments - The decoded segments of the path that names nothing. A trailing slash is not one.
 * @param search - The request's query, such as `?a=1`, or `''`.
 */
export function matchRedirects(
  rules: readonly RedirectRule[],
  segments: readonly string[],
  search: string
): RedirectMatch | undefined {
  for (const rule of rules) {
    const values = matchRule(rule.from, segments)
    if (values == null) continue
    const to = rule.to.replace(
      /:(\w+)/g,
      (written, name: string) => values.get(name) ?? written
    )
    if (rule.status === 200 || rule.status >= 400) {
      // A rewrite serves a file: the target's query and fragment name nothing in the site.
      const path = to.split(/[?#]/)[0] as string
      return {
        kind: 'serve',
        status: rule.status as ServeStatus,
        path,
      }
    }
    return {
      kind: 'redirect',
      status: rule.status as RedirectStatus,
      location: withQuery(to, search),
    }
  }
  return undefined
}

/** The values of a pattern's placeholders and splat, encoded, or `undefined` when it does not match. */
function matchRule(
  from: readonly string[],
  segments: readonly string[]
): Map<string, string> | undefined {
  const values = new Map<string, string>()
  for (const [index, part] of from.entries()) {
    if (part === '*') {
      values.set('splat', segments.slice(index).map(encodeSegment).join('/'))
      return values
    }
    const segment = segments[index]
    if (segment == null) return undefined
    const name = placeholder(part)
    if (name != null) values.set(name, encodeSegment(segment))
    else if (part !== segment) return undefined
  }
  return from.length === segments.length ? values : undefined
}

/**
 * A redirect's path, written so that a prefix put in front of it stays in
 * front: its `.` and `..` segments resolved, and each segment encoded once.
 * Its trailing slash, query, and fragment are kept. A share puts its own
 * prefix in front, and a browser that resolved a `..` after the prefix
 * would send the frame out of the share.
 *
 * @param location - A path that starts with `/`, with its query and fragment.
 * @throws {PathError} When a `..` climbs above the root.
 */
export function canonicalLocation(location: string): string {
  const end = location.search(/[?#]/)
  const path = end === -1 ? location : location.slice(0, end)
  const rest = end === -1 ? '' : location.slice(end)
  const segments = pathSegments(path)
  const slash = segments.length > 0 && /\/\.{0,2}$/.test(path) ? '/' : ''
  return `/${segments.map(encodeSegment).join('/')}${slash}${rest}`
}

/**
 * A target with the request's query. A name in both keeps the request's
 * values, as the spec asks. The values are encoded with `encodeURIComponent`,
 * so a space stays `%20`.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/#query-parameters
 */
function withQuery(to: string, search: string): string {
  const own = new URLSearchParams(search)
  if ([...own.keys()].length === 0) return to
  const hash = to.indexOf('#')
  const fragment = hash === -1 ? '' : to.slice(hash)
  const rest = hash === -1 ? to : to.slice(0, hash)
  const mark = rest.indexOf('?')
  const base = mark === -1 ? rest : rest.slice(0, mark)
  const target = new URLSearchParams(mark === -1 ? '' : rest.slice(mark))
  const pairs = [...[...target].filter(([name]) => !own.has(name)), ...own]
  const query = pairs
    .map(
      ([name, value]) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(value)}`
    )
    .join('&')
  return `${base}?${query}${fragment}`
}
