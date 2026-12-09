/**
 * In-memory app shell cache for the service worker.
 *
 * The shell and its assets are never stored in the Cache API because page
 * script on a content origin can write to that cache. Instead, the shell stays
 * in the worker's own memory and falls back to the browser's HTTP cache, which
 * page script cannot tamper with.
 *
 * @module
 */

/** Milliseconds between two checks for a new shell. */
const SHELL_REFRESH_MS = 60_000

/** Headers that describe the response on the wire, not the copy the worker keeps. */
const WIRE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'link',
])

/** The shell as the server last sent it, kept in the worker's memory. */
let shellCopy:
  | { body: ArrayBuffer; headers: [string, string][]; at: number }
  | undefined

/** A response from the copy in memory. */
function shellResponse(): Response | undefined {
  if (shellCopy == null) return undefined
  return new Response(shellCopy.body.slice(0), { headers: shellCopy.headers })
}

/**
 * Fetch the shell and keep it in memory. Any path outside `/_fp/` returns it.
 *
 * @param cache - `no-cache` asks the server. `force-cache` takes the HTTP cache's copy when it has one.
 */
export async function loadShell(
  cache: 'no-cache' | 'force-cache'
): Promise<Response | undefined> {
  const response = await fetch('/', { cache })
  const type = response.headers.get('content-type') ?? ''
  if (!response.ok || !type.includes('text/html')) return undefined
  shellCopy = {
    body: await response.arrayBuffer(),
    // The body is already decoded, and the preloads are for the browser's own first request.
    headers: [...response.headers].filter(
      ([name]) => !WIRE_HEADERS.has(name.toLowerCase())
    ),
    // A copy from the HTTP cache may be old, so it is checked on the next use.
    at: cache === 'no-cache' ? Date.now() : 0,
  }
  return shellResponse()
}

/**
 * The app shell: from memory at once, checked against the server at most
 * once a minute. A worker that has just started takes the HTTP cache's copy,
 * which also works offline, and checks it in the background.
 */
export async function shell(event: FetchEvent): Promise<Response> {
  const refresh = (): void => {
    if (Date.now() - (shellCopy?.at ?? 0) > SHELL_REFRESH_MS)
      event.waitUntil(loadShell('no-cache').catch(() => undefined))
  }
  const kept = shellResponse()
  if (kept != null) {
    refresh()
    return kept
  }
  const cached = await loadShell('force-cache').catch(() => undefined)
  if (cached != null) {
    refresh()
    return cached
  }
  return new Response('filecoin.page is offline', { status: 503 })
}
