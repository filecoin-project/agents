/**
 * Decrypted share relay for the service worker.
 *
 * Keys never enter the service worker. Instead, requests under
 * `/_fp/enc/{session}/…` are relayed over a private `MessageChannel` to the
 * window client that holds the decrypted session, and responses carry strict
 * sandboxing, `no-store`, and `no-referrer` headers.
 *
 * @module
 */

import { asksDownload, pathSegments } from '../shared/address.ts'
import { evictOldest } from '../shared/cache.ts'
import { contentTypeHeader } from '../shared/media.ts'
import {
  ENCRYPTED_PREFIX,
  type ReadChunk,
  type ReadHead,
  type ReadRequest,
  type SessionsRequest,
} from '../shared/protocol.ts'
import { attachment } from './http.ts'

declare const self: ServiceWorkerGlobalScope

/** Maximum session-to-client mappings kept in memory. */
const MAX_SESSIONS = 64
/** Milliseconds a page may take to start answering a read of a decrypted file. */
const READ_TIMEOUT_MS = 15_000
/** Milliseconds the open pages get to say which share sessions they hold. */
const SESSIONS_TIMEOUT_MS = 1_000
/** Milliseconds between two checks that the page that decrypts a file is still open. */
const PAGE_CHECK_MS = 5000

/**
 * The policy of every decrypted response. A document made from one runs no
 * script and loads nothing from another site, because a request would tell
 * that site who opened the share. `sandbox` applies however the document is
 * opened: in the viewer's frame, or in a tab of its own. That covers an SVG
 * as much as an HTML page.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox
 */
const DECRYPTED_CSP =
  "default-src 'self' data: blob: 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin"

/** The page that holds each share session, by client id. Kept in memory only. */
const sessionPages = new Map<string, string>()

/** The session and the site root of a URL under {@link ENCRYPTED_PREFIX}, such as a frame's own URL. */
export function encryptedBase(
  href: string | undefined
): { session: string; base: string[] } | undefined {
  if (href == null || href === '') return undefined
  const url = new URL(href)
  if (
    url.origin !== self.location.origin ||
    !url.pathname.startsWith(ENCRYPTED_PREFIX)
  )
    return undefined
  let inside: string[]
  try {
    inside = pathSegments(url.pathname.slice(ENCRYPTED_PREFIX.length))
  } catch {
    return undefined
  }
  const [session, first] = inside
  return session == null
    ? undefined
    : { session, base: first == null ? [] : [first] }
}

/**
 * The page that holds a share session. A session the worker does not know,
 * as after a restart, is found by asking every open page which sessions it
 * holds. The question names no session, so a stored page on the same origin
 * learns no id from it and cannot claim one: a session belongs to the first
 * page that names it.
 *
 * @param session - The session id from the request's path.
 */
async function sessionPage(
  session: string,
  signal: AbortSignal
): Promise<WindowClient | undefined> {
  if (!sessionPages.has(session)) {
    const pages = (await self.clients.matchAll({ type: 'window' })).filter(
      (page) => !new URL(page.url).pathname.startsWith(ENCRYPTED_PREFIX)
    )
    const ports: MessagePort[] = []
    await new Promise<void>((resolve) => {
      let waiting = pages.length
      /** End the wait: no timer, no listener, and no port stays behind. */
      const finish = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      // A page answers from memory, so a page that has not answered by now will not.
      const timer = setTimeout(finish, SESSIONS_TIMEOUT_MS)
      signal.addEventListener('abort', finish, { once: true })
      if (waiting === 0 || signal.aborted) {
        finish()
        return
      }
      for (const page of pages) {
        const { port1, port2 } = new MessageChannel()
        ports.push(port1)
        port1.onmessage = (event: MessageEvent<unknown>) => {
          const held = Array.isArray(event.data) ? event.data : []
          for (const id of held.slice(0, MAX_SESSIONS))
            if (typeof id === 'string' && !sessionPages.has(id))
              sessionPages.set(id, page.id)
          if (--waiting === 0 || sessionPages.has(session)) finish()
        }
        const message: SessionsRequest = { type: 'fp-sessions', port: port2 }
        page.postMessage(message, [port2])
      }
    })
    for (const port of ports) port.close()
    evictOldest(sessionPages, MAX_SESSIONS, session)
  }
  const id = sessionPages.get(session)
  if (id == null) return undefined
  const page = await self.clients.get(id)
  if (page == null || page.type !== 'window') {
    // The page has closed, and its session went with it.
    sessionPages.delete(session)
    return undefined
  }
  return page as WindowClient
}

/**
 * Serve a decrypted file. The worker asks the page that holds the session,
 * which answers with a head and then chunks, one per pull, so a slow reader
 * slows the decryption instead of filling memory.
 */
export async function relay(
  session: string,
  path: string[],
  request: Request
): Promise<Response> {
  const holder = await sessionPage(session, request.signal)
  const locked: ReadHead = {
    ok: false,
    status: 504,
    message: 'This share is locked. Open its link again.',
  }
  const head = request.method === 'HEAD'
  // The page that holds the session answers on a port of its own. One that has dropped the session answers 404.
  const answer =
    holder == null
      ? { head: locked }
      : await new Promise<{ head: ReadHead; port?: MessagePort }>((resolve) => {
          const { port1, port2 } = new MessageChannel()
          /** Give up on the head: the page is told to stop, and the port goes. */
          const giveUp = (): void => {
            clearTimeout(timer)
            request.signal.removeEventListener('abort', giveUp)
            port1.postMessage('cancel')
            port1.close()
            resolve({ head: locked })
          }
          const timer = setTimeout(giveUp, READ_TIMEOUT_MS)
          // A request the browser has cancelled does not wait for its head.
          request.signal.addEventListener('abort', giveUp, { once: true })
          port1.onmessage = (event: MessageEvent<ReadHead>) => {
            clearTimeout(timer)
            request.signal.removeEventListener('abort', giveUp)
            if (event.data.ok) resolve({ head: event.data, port: port1 })
            else {
              port1.close()
              resolve({ head: event.data })
            }
          }
          const message: ReadRequest = {
            type: 'fp-read',
            session,
            path,
            // A range applies to GET only. A decrypted file has no validator for `If-Range`
            // to match, so a request that sends one gets the whole file.
            range:
              head || request.headers.has('if-range')
                ? null
                : request.headers.get('range'),
            search: new URL(request.url).search,
            port: port2,
          }
          holder.postMessage(message, [port2])
        })
  const first = answer.head
  const port1 = answer.port
  // A rule of the share's `_redirects` sends the frame elsewhere in the same share, and nowhere
  // else. The check reads the URL as the browser will, after it resolves the path.
  if (!first.ok && first.location != null) {
    const target = new URL(first.location, self.location.origin)
    const inShare =
      target.origin === self.location.origin &&
      target.pathname.startsWith(`${ENCRYPTED_PREFIX}${session}/`)
    if (inShare && [301, 302, 303, 307, 308].includes(first.status))
      return Response.redirect(target.href, first.status)
    return new Response('Not found', {
      status: 404,
      headers: { 'cache-control': 'no-store' },
    })
  }
  if (!first.ok || port1 == null) {
    const headers = new Headers({ 'cache-control': 'no-store' })
    if (!first.ok && first.size != null)
      headers.set('content-range', `bytes */${first.size}`)
    return new Response(first.ok ? '' : first.message, {
      status: first.ok ? 500 : first.status,
      headers,
    })
  }
  /** Tell the page to stop, and let go of the port. */
  const stop = (): void => {
    port1.postMessage('cancel')
    port1.close()
  }
  const url = new URL(request.url)
  if (first.directory && !url.pathname.endsWith('/')) {
    // The page's relative links resolve against the folder only when its URL ends with a slash.
    stop()
    return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 302)
  }
  const headers = new Headers({
    'content-type': contentTypeHeader(first.type),
    'content-length': String(first.end - first.start),
    'accept-ranges': 'bytes',
    // Decrypted bytes stay out of every cache.
    'cache-control': 'no-store',
    'content-security-policy': DECRYPTED_CSP,
    'x-content-type-options': 'nosniff',
    // A decrypted page opened in a tab of its own would otherwise name this origin, and so the share's CID, to every site it links to.
    'referrer-policy': 'no-referrer',
  })
  if (asksDownload(url))
    headers.set(
      'content-disposition',
      attachment(url.searchParams.get('filename') || path.at(-1) || 'download')
    )
  if (first.partial)
    headers.set(
      'content-range',
      `bytes ${first.start}-${first.end - 1}/${first.size}`
    )
  const status = first.partial ? 206 : (first.status ?? 200)
  if (head) {
    // Nothing is read, so the page's side of the read is told to stop.
    stop()
    return new Response(null, { status, headers })
  }
  const owner = holder
  /** Ends the wait of the pull under way, however the stream ends. */
  let release: (() => void) | undefined
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        return new Promise<void>((resolve) => {
          let settled = false
          /** One way out for a chunk, the end, a cancel, and a page that closed. */
          const done = (finish?: () => void): void => {
            if (settled) return
            settled = true
            clearInterval(watch)
            release = undefined
            finish?.()
            resolve()
          }
          release = done
          // Decryption may wait on a slow provider, so the pull has no deadline of its own.
          // It ends when the page that decrypts has closed, which would leave it waiting for good.
          const watch = setInterval(() => {
            void self.clients.get(owner?.id ?? '').then((open) => {
              if (open != null) return
              done(() => {
                port1.close()
                controller.error(
                  new Error('The page that holds the key closed')
                )
              })
            })
          }, PAGE_CHECK_MS)
          port1.onmessage = (event: MessageEvent<ReadChunk>) => {
            const chunk = event.data
            done(() => {
              if ('bytes' in chunk) controller.enqueue(chunk.bytes)
              else {
                if ('error' in chunk) controller.error(new Error(chunk.error))
                else controller.close()
                port1.close()
              }
            })
          }
          port1.postMessage('pull')
        })
      },
      cancel() {
        release?.()
        stop()
      },
    },
    { highWaterMark: 0 }
  )
  return new Response(body, { status, headers })
}
