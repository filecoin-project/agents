/**
 * `_redirects` rule loading, caching, and response/stat evaluation for the
 * service worker.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/
 * @module
 */

import { RetrievalError } from '../ipfs/errors.ts'
import type { Gateway } from '../ipfs/gateway.ts'
import { asksDownload, pathSegments, type Site } from '../shared/address.ts'
import { evictOldest } from '../shared/cache.ts'
import { viewerKind } from '../shared/media.ts'
import type { Stat, StatReply } from '../shared/protocol.ts'
import {
  MAX_REDIRECTS_BYTES,
  matchRedirects,
  parseRedirects,
  REDIRECTS_FILE,
  type RedirectMatch,
  type RedirectRule,
  RedirectsError,
} from '../shared/redirects.ts'
import {
  fileResponse,
  namesNothing,
  openRanged,
  type Root,
  statFile,
} from './http.ts'
import { shell } from './shell.ts'

/** Site roots whose `_redirects` rules are kept, at most. A DNSLink name brings a new root with each release. */
const MAX_RULE_ROOTS = 8

/** The `_redirects` rules of each site root, by {@link ruleKey}: `undefined` for a root without the file. */
const ruleBook = new Map<string, Promise<RedirectRule[] | undefined>>()

/** Whether each site root has a `_redirects` file, by {@link ruleKey}. */
const ruleFiles = new Map<string, Promise<boolean>>()

/** The key of a site root in {@link ruleBook} and {@link ruleFiles}. */
const ruleKey = ({ cid, base }: Root): string =>
  [cid.toString(), ...base].join('/')

/**
 * Whether a site root has a `_redirects` file, without reading it. The
 * block of the site's root directory answers, which the shell asks for
 * next in any case. A lookup that fails counts as yes for that request.
 */
export function hasRulesFile(gateway: Gateway, root: Root): Promise<boolean> {
  const key = ruleKey(root)
  let found = ruleFiles.get(key)
  if (found == null) {
    // The directory's own block lists the name, so the file's bytes are never asked for.
    found = gateway
      .has(root.cid, REDIRECTS_FILE, undefined, root.base)
      .catch(() => {
        ruleFiles.delete(key)
        return true
      })
    ruleFiles.set(key, found)
    evictOldest(ruleFiles, MAX_RULE_ROOTS)
  }
  return found
}

/** Read and parse the `_redirects` file of a site root. */
async function readRules(
  gateway: Gateway,
  { cid, base }: Root
): Promise<RedirectRule[] | undefined> {
  const path = [...base, REDIRECTS_FILE]
  // The site root's block says whether the file is there, so no provider is asked for a file most sites lack.
  if (!(await hasRulesFile(gateway, { cid, base }))) return undefined
  let info: Stat
  try {
    info = await gateway.stat(cid, path)
  } catch (error) {
    if (error instanceof RetrievalError && error.code === 'not-found')
      return undefined
    throw error
  }
  if (info.kind !== 'file')
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE} is a folder, not a file`
    )
  if (info.size > MAX_REDIRECTS_BYTES)
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE}: the file is ${info.size} bytes, and the limit is ${MAX_REDIRECTS_BYTES} (64 KiB)`
    )
  const opened = await gateway.open(cid, path)
  if (!('body' in opened))
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE} is a folder, not a file`
    )
  const bytes = new Uint8Array(await new Response(opened.body).arrayBuffer())
  try {
    return parseRedirects(bytes)
  } catch (error) {
    if (error instanceof RedirectsError)
      throw new RetrievalError(
        'bad-redirects',
        `${REDIRECTS_FILE}: ${error.message}`,
        { cause: error }
      )
    throw error
  }
}

/**
 * The rules of a site's `_redirects` file, read once for each root. A root
 * never changes, so neither do its rules. A read that fails is tried again
 * by the next request.
 *
 * @throws {RetrievalError} `bad-redirects` when the file is not a file, is too large, or does not parse.
 */
function siteRules(
  gateway: Gateway,
  root: Root
): Promise<RedirectRule[] | undefined> {
  const key = ruleKey(root)
  let rules = ruleBook.get(key)
  if (rules == null) {
    rules = readRules(gateway, root).catch((error: unknown) => {
      // A broken file stays broken. Any other failure is tried again.
      if (!(error instanceof RetrievalError && error.code === 'bad-redirects'))
        ruleBook.delete(key)
      throw error
    })
    ruleBook.set(key, rules)
    evictOldest(ruleBook, MAX_RULE_ROOTS)
  }
  return rules
}

/** What the site's `_redirects` says about a path that names nothing. */
async function ruleFor(
  gateway: Gateway,
  root: Root,
  own: readonly string[],
  url: URL
): Promise<RedirectMatch | undefined> {
  const rules = await siteRules(gateway, root)
  return rules == null ? undefined : matchRedirects(rules, own, url.search)
}

/**
 * The absolute URL of a rule's redirect. An `ipfs://` or `ipns://` target
 * goes through the apex, which sends it to the origin of its CID or name.
 */
function redirectUrl(
  location: string,
  url: URL,
  site: Site | undefined
): string {
  if (location.startsWith('/')) return `${url.origin}${location}`
  const target = new URL(location)
  if (
    (target.protocol === 'ipfs:' || target.protocol === 'ipns:') &&
    site != null
  ) {
    const namespace = target.protocol.slice(0, -1)
    // A URL with a scheme the browser does not know keeps its host as written.
    return `${url.protocol}//${site.base}/${namespace}/${target.host}${target.pathname === '' ? '/' : target.pathname}${target.search}${target.hash}`
  }
  return target.href
}

/**
 * The segments of the file a rule serves, under the site's root.
 *
 * @throws {RetrievalError} `bad-redirects` when the target climbs above the root.
 */
function ruleTarget(path: string): string[] {
  try {
    return pathSegments(path)
  } catch {
    throw new RetrievalError(
      'bad-redirects',
      `${REDIRECTS_FILE}: the target ${path} leaves the site`
    )
  }
}

/**
 * Answer a request whose path names nothing with the site's `_redirects`:
 * a redirect, or the file a rule serves with the rule's status. A page
 * whose file opens in a viewer gets the shell, which asks
 * `/_fp/api/stat` about the same path. A rule whose file is missing as
 * well answers nothing: rules are applied once, as the spec says.
 *
 * @returns The response, or `undefined` when no rule applies.
 */
export async function contentByRule(
  gateway: Gateway,
  site: Site | undefined,
  event: FetchEvent,
  url: URL,
  root: Root,
  own: readonly string[]
): Promise<Response | undefined> {
  const { request } = event
  const match = await ruleFor(gateway, root, own, url)
  if (match == null) return undefined
  if (match.kind === 'redirect')
    return Response.redirect(
      redirectUrl(match.location, url, site),
      match.status
    )
  const segments = [...root.base, ...ruleTarget(match.path)]
  const status = match.status
  const page = request.mode === 'navigate' && request.destination === 'document'
  const wantsBytes = asksDownload(url)
  try {
    if (request.method === 'HEAD') {
      const info = await statFile(
        gateway,
        root.cid,
        segments,
        true,
        request.signal
      )
      if (info == null) return undefined
      return fileResponse(
        { stat: info, start: 0, end: info.size, partial: false, body: null },
        request,
        url,
        site,
        status
      )
    }
    // A range applies to the file a rewrite serves. An error page is sent whole.
    const opened =
      status === 200
        ? await openRanged(gateway, root.cid, segments, request)
        : await gateway.open(root.cid, segments, {
            index: true,
            signal: request.signal,
          })
    if (!('body' in opened)) return undefined
    if (page && !wantsBytes && viewerKind(opened.stat.type ?? '') !== 'html') {
      void opened.body.cancel()
      return await shell(event)
    }
    return fileResponse(opened, request, url, site, status)
  } catch (error) {
    if (namesNothing(error)) return undefined
    throw error
  }
}

/**
 * The stat of a path that names nothing, as the site's `_redirects`
 * answers it, or `undefined` when no rule applies.
 */
export async function statByRule(
  gateway: Gateway,
  site: Site | undefined,
  root: Root,
  own: readonly string[],
  url: URL,
  signal: AbortSignal
): Promise<StatReply | undefined> {
  // The query of the page's own address, which a redirect keeps. The stat request's own query holds the path.
  const page = new URL(url.origin)
  page.search = url.searchParams.get('search') ?? ''
  const match = await ruleFor(gateway, root, own, page)
  if (match == null) return undefined
  if (match.kind === 'redirect')
    return { redirect: redirectUrl(match.location, page, site) }
  try {
    const segments = [...root.base, ...ruleTarget(match.path)]
    // The page stays at its own address, so a folder's page is the file it gets, not a folder to add a slash to.
    const stat = await statFile(gateway, root.cid, segments, true, signal)
    if (stat == null) return undefined
    return match.status === 200 ? { stat } : { stat, status: match.status }
  } catch (error) {
    if (namesNothing(error)) return undefined
    throw error
  }
}
