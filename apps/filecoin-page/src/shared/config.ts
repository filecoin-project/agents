/**
 * Build-time settings, read from Vite's `VITE_*` variables.
 *
 * @see https://vite.dev/guide/env-and-mode
 * @module
 */

/** The routers asked when `VITE_ROUTERS` is not set. cid.contact is IPNI, where Filecoin providers advertise. */
const DEFAULT_ROUTERS = 'https://cid.contact,https://delegated-ipfs.dev'

/** Delegated routing base URLs, asked at the same time. */
export const ROUTERS: readonly string[] = (
  (import.meta.env.VITE_ROUTERS as string | undefined) ?? DEFAULT_ROUTERS
)
  .split(',')
  .map((router) => router.trim())
  .filter((router) => router !== '')

/** Whether plain-http gateways count as providers. On only in development and tests. */
export const ALLOW_HTTP: boolean =
  import.meta.env.DEV || import.meta.env.VITE_ALLOW_HTTP === 'true'

/** The resolvers asked when `VITE_DNS_RESOLVERS` is not set. Both answer the JSON API with CORS headers. */
const DEFAULT_DNS_RESOLVERS =
  'https://cloudflare-dns.com/dns-query,https://dns.google/resolve'

/**
 * DNS-over-HTTPS endpoints for DNSLink lookups, asked at the same time.
 *
 * @see https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/
 */
export const DNS_RESOLVERS: readonly string[] = (
  (import.meta.env.VITE_DNS_RESOLVERS as string | undefined) ??
  DEFAULT_DNS_RESOLVERS
)
  .split(',')
  .map((resolver) => resolver.trim())
  .filter((resolver) => resolver !== '')
