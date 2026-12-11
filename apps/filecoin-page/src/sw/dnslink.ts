/**
 * DNSLink resolution and per-client root binding for the service worker.
 *
 * Online requests never trust the Cache API's DNSLink record because page
 * script on a content origin can write to that cache. The stored record is read
 * lazily only when no DNS resolver answers (such as offline), so a visited
 * site still works offline without letting a page pin the name when online.
 *
 * @module
 */

import { type Cid, parseCid } from '@filecoin-project/unixfs/cid'
import { clampTtl, type DnsLink, resolveDnsLink } from '../ipfs/dnslink.ts'
import { RetrievalError } from '../ipfs/errors.ts'
import type { ByteStore } from '../ipfs/network.ts'
import { evictOldest } from '../shared/cache.ts'
import { DNS_RESOLVERS } from '../shared/config.ts'
import type { Root } from './http.ts'

/** Pages whose root is remembered before the oldest entries are dropped. */
const MAX_BOUND_CLIENTS = 64

/** Milliseconds a navigation waits for a fresh DNSLink answer before it uses the last one. */
const LINK_WAIT_MS = 1500

/** The last DNS-confirmed answer for this origin's name, and when it arrived. */
let link: { root: Root; ttl: number; at: number } | undefined
let linkRefresh: Promise<Root> | undefined

/** The root each open page was loaded from, by client id. */
const bound = new Map<string, Root>()

/** Whether a value is a list of path segments. */
const isPath = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((segment) => typeof segment === 'string')

/** Whether an error says that no DNS resolver answered, as when the browser is offline. */
const noAnswer = (error: unknown): boolean =>
  error instanceof RetrievalError && error.code === 'unavailable'

/** Remember the root a page's document came from, keeping at most {@link MAX_BOUND_CLIENTS} entries. */
function bind(clientId: string, root: Root): void {
  if (clientId === '') return
  bound.delete(clientId)
  bound.set(clientId, root)
  evictOldest(bound, MAX_BOUND_CLIENTS)
}

/** Keep a DNS-confirmed answer in memory and in the store for offline fallback. */
function keepLink(
  domain: string,
  answer: Pick<DnsLink, 'cid' | 'path' | 'ttl'>,
  store: ByteStore
): Root {
  link = {
    root: { cid: answer.cid, base: answer.path },
    ttl: clampTtl(answer.ttl),
    at: Date.now(),
  }
  const saved = {
    cid: answer.cid.toString(),
    path: answer.path,
    ttl: link.ttl,
    at: link.at,
  }
  void store.set(
    `dnslink/${domain}`,
    new TextEncoder().encode(JSON.stringify(saved))
  )
  return link.root
}

/**
 * Read the last stored DNSLink record for offline fallback only. Never writes
 * into {@link link}, so the next request once online still asks DNS.
 */
async function readStoredLink(
  domain: string,
  store: ByteStore
): Promise<Root | undefined> {
  const saved = await store.get(`dnslink/${domain}`).catch(() => undefined)
  if (saved == null) return undefined
  try {
    const { cid, path } = JSON.parse(new TextDecoder().decode(saved)) as {
      cid: string
      path: unknown
    }
    if (!isPath(path)) return undefined
    return { cid: parseCid(cid), base: path }
  } catch {
    return undefined
  }
}

/**
 * Ask DNS what the name points at now, and keep the answer for offline use.
 * When DNS answers that the name has no usable record, the last root is
 * forgotten in memory and in the store. Only a lookup that no resolver
 * answered falls back to the last in-memory or stored record.
 */
function refreshLink(domain: string, store: ByteStore): Promise<Root> {
  linkRefresh ??= resolveDnsLink(domain, { resolvers: DNS_RESOLVERS })
    .then(
      (answer) => keepLink(domain, answer, store),
      async (error: unknown) => {
        if (noAnswer(error)) {
          if (link != null) return link.root
          const stored = await readStoredLink(domain, store)
          if (stored != null) return stored
        } else {
          link = undefined
          // A page bound to the old root a moment ago reads it no longer.
          bound.clear()
          void store.delete?.(`dnslink/${domain}`).catch(() => undefined)
        }
        throw error
      }
    )
    .finally(() => {
      linkRefresh = undefined
    })
  return linkRefresh
}

/** The CID that this origin's DNSLink name currently resolves to, once confirmed by DNS. */
export const currentLinkCid = (): Cid | undefined => link?.root.cid

/**
 * Resolve a DNSLink origin's root for a request. Navigations refresh past the
 * TTL (waiting briefly for a fresh answer before using the last confirmed
 * one). Subresources read the root their document was bound to.
 *
 * @param domain - This origin's DNSLink domain.
 * @param store - Persistent store used only to persist answers and read offline fallbacks.
 * @param event - The fetch event whose client is bound to the resolved root.
 * @throws {RetrievalError} When DNS has no record and no earlier answer is kept.
 */
export async function resolveSiteLink(
  domain: string,
  store: ByteStore,
  event: FetchEvent
): Promise<Root> {
  const navigation = event.request.mode === 'navigate'
  if (!navigation) {
    const known = bound.get(event.clientId)
    if (known != null) return known
  }
  let root: Root
  if (link == null) root = await refreshLink(domain, store)
  else if (!navigation || Date.now() - link.at < link.ttl * 1000)
    root = link.root
  else {
    const last = link.root
    const fresh = refreshLink(domain, store)
    const wait = new Promise<Root>((resolve) =>
      setTimeout(() => resolve(last), LINK_WAIT_MS)
    )
    // A slow answer still lands in `link`, and a slow "no record" still forgets the root.
    fresh.catch(() => undefined)
    root = await Promise.race([fresh, wait])
  }
  // A page that was open before the worker restarted is bound on its first request.
  bind(navigation ? event.resultingClientId : event.clientId, root)
  return root
}
