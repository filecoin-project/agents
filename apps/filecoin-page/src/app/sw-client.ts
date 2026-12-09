/**
 * The page's side of the service worker: registration and the JSON endpoints.
 *
 * @module
 */

import { encodePath } from '../shared/address.ts'
import {
  type ApiError,
  PIECE_PATH,
  type PieceReply,
  PROVIDERS_PATH,
  PROVIDERS_ROOT_PARAM,
  type ProvidersReply,
  STAT_PATH,
  type Stat,
  type StatReply,
  SW_PATH,
  TREE_PATH,
  type TreeEntry,
  type TreeLine,
} from '../shared/protocol.ts'

/** A failure the page shows: a stable code and a message. */
export class AppError extends Error {
  override readonly name = 'AppError'
  /** The stable code, such as `not-found` or `no-providers`. */
  readonly code: string
  /** For a piece that is not downloaded here: a provider's own link to it, which nothing checks. */
  direct?: string

  /**
   * @param code - The stable code.
   * @param message - What failed, safe to show.
   */
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * The page's error for a failure the service worker reported.
 *
 * @param error - The failure.
 */
export function fromApi(
  error: Pick<ApiError, 'message' | 'direct'> & {
    code: string
  }
): AppError {
  const failure = new AppError(error.code, error.message)
  if (error.direct != null) failure.direct = error.direct
  return failure
}

/** Milliseconds to wait for the worker to take control before one reload. */
const CONTROL_TIMEOUT_MS = 4000
/** Session storage key for the service-worker control-timeout reload guard. */
const SW_RELOAD_KEY = 'fp-reloaded'
/** Milliseconds within which a second reload of one URL counts as a loop. */
const RELOAD_LOOP_MS = 10_000

/**
 * Reload the page once for `key`, unless this URL was reloaded under the same
 * key within {@link RELOAD_LOOP_MS}. When `sessionStorage` is unavailable,
 * reloads only if `fallback` is true.
 *
 * @param key - Session storage key for this reload guard.
 * @param fallback - Whether to reload when `sessionStorage` throws.
 * @returns Whether `location.reload()` was triggered.
 */
export function reloadOnce(key: string, fallback = false): boolean {
  try {
    const [href, at] = (sessionStorage.getItem(key) ?? '').split(' ')
    if (href === location.href && Date.now() - Number(at) < RELOAD_LOOP_MS)
      return false
    sessionStorage.setItem(key, `${location.href} ${Date.now()}`)
  } catch {
    if (!fallback) return false
  }
  location.reload()
  return true
}

/** Fetch a service worker JSON endpoint, throwing if the worker did not answer with JSON. */
async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!(response.headers.get('content-type') ?? '').includes('json'))
    throw new AppError(
      'failed',
      'The service worker did not answer. Reload the page.'
    )
  return (await response.json()) as T
}

/**
 * Register the service worker and wait until it controls this page. A page
 * loaded with a forced reload is never controlled, so after a timeout the
 * page reloads once.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register
 * @throws {AppError} `no-service-worker` when the browser has none, such as some private windows.
 */
export async function ensureServiceWorker(): Promise<void> {
  const container = navigator.serviceWorker as
    | ServiceWorkerContainer
    | undefined
  if (container == null)
    throw new AppError(
      'no-service-worker',
      'This browser has service workers turned off, so filecoin.page cannot verify content here. Try a normal window or another browser.'
    )
  const controlled = new Promise<void>((resolve) => {
    if (container.controller == null)
      container.addEventListener('controllerchange', () => resolve(), {
        once: true,
      })
    else resolve()
  })
  await container.register(SW_PATH, {
    scope: '/',
    type: import.meta.env.DEV ? 'module' : 'classic',
    updateViaCache: 'none',
  })
  const timeout = new Promise<'timeout'>((resolve) =>
    setTimeout(() => resolve('timeout'), CONTROL_TIMEOUT_MS)
  )
  if ((await Promise.race([controlled, timeout])) !== 'timeout') {
    try {
      sessionStorage.removeItem(SW_RELOAD_KEY)
    } catch {
      // Session storage can be blocked in restricted private windows.
    }
    return
  }
  if (reloadOnce(SW_RELOAD_KEY)) await new Promise(() => undefined)
  throw new AppError(
    'no-service-worker',
    'The service worker did not start. Reload the page.'
  )
}

/**
 * Ask the service worker what a path names. For a path that names nothing,
 * the site's `_redirects` file may answer: with the file a rule serves in
 * its place, or with a redirect, which this page follows at once.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/
 * @param segments - The decoded path segments.
 * @param guess - Set for a name in the root that may well be missing. The worker then asks no provider for a file the root does not list.
 * @throws {AppError} With the retrieval code.
 */
export async function statPath(
  segments: readonly string[],
  guess = false
): Promise<Stat> {
  const query = new URLSearchParams({ path: encodePath(segments) })
  if (guess) query.set('guess', '1')
  // A redirect keeps the page's own query, as the spec asks.
  else if (location.search !== '') query.set('search', location.search)
  const reply = await fetchJson<StatReply>(`${STAT_PATH}?${query}`)
  if ('error' in reply) throw fromApi(reply.error)
  if ('redirect' in reply) {
    // An HTTP redirect keeps the fragment of the address when its target has none, and so does this one.
    const target = new URL(reply.redirect)
    if (target.hash === '' && !reply.redirect.endsWith('#'))
      target.hash = location.hash
    location.replace(target)
    // The page is leaving, so nothing waits on an answer.
    return await new Promise<never>(() => undefined)
  }
  return reply.stat
}

/**
 * Ask the service worker where this origin's content comes from. An origin
 * whose worker does not answer has no known provider.
 */
export async function listProviders(root = false): Promise<ProvidersReply> {
  try {
    return await fetchJson<ProvidersReply>(
      root ? `${PROVIDERS_PATH}?${PROVIDERS_ROOT_PARAM}` : PROVIDERS_PATH
    )
  } catch {
    return { providers: [] }
  }
}

/**
 * Ask the service worker how far this origin's piece is.
 *
 * @param start - Set for a page's first question, which starts a load that failed before again.
 * @throws {AppError} `failed` when the worker does not answer.
 */
export async function pieceStatus(start: boolean): Promise<PieceReply> {
  const params = new URLSearchParams(location.search)
  const query = new URLSearchParams()
  // The piece's link says where to look for it.
  for (const name of ['network', 'provider']) {
    const value = params.get(name)
    if (value != null) query.set(name, value)
  }
  if (start) query.set('start', '1')
  return await fetchJson<PieceReply>(`${PIECE_PATH}?${query}`)
}

/**
 * List a directory and everything under it, one batch per directory.
 *
 * @param segments - The decoded path segments of the directory.
 * @param onEntries - Called with each batch. Paths are relative to the directory.
 * @param signal - Stops the listing.
 * @returns Whether the listing stopped at its entry limit.
 * @throws {AppError} With the retrieval code.
 */
export async function listTree(
  segments: readonly string[],
  onEntries: (entries: TreeEntry[]) => void,
  signal?: AbortSignal
): Promise<{ truncated: boolean }> {
  const response = await fetch(
    `${TREE_PATH}?path=${encodeURIComponent(encodePath(segments))}`,
    signal == null ? {} : { signal }
  )
  // Without the worker, the server answers this path with a plain 404.
  if (
    !response.ok ||
    response.body == null ||
    !(response.headers.get('content-type') ?? '').includes('ndjson')
  )
    throw new AppError(
      'failed',
      'The service worker did not answer. Reload the page.'
    )
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (value != null) buffer += value
    const lines = buffer.split('\n')
    buffer = done ? '' : (lines.pop() ?? '')
    for (const text of lines) {
      if (text === '') continue
      const line = JSON.parse(text) as TreeLine
      if ('error' in line) throw fromApi(line.error)
      if ('done' in line) return { truncated: line.truncated }
      onEntries(line.entries)
    }
    if (done) return { truncated: false }
  }
}
