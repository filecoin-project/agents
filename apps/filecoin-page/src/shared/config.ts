/**
 * Build-time settings, read from Vite's `VITE_*` variables.
 *
 * @see https://vite.dev/guide/env-and-mode
 * @module
 */

/**
 * The host of the apex, where the home page lives and under which every
 * content origin is one label. Set `VITE_APEX_HOST` for another deployment.
 */
export const APEX_HOST: string =
  (import.meta.env.VITE_APEX_HOST as string | undefined) ?? 'filecoin.page'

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

/** The gateway tried last when `VITE_FALLBACK_GATEWAYS` is not set: the IPFS Foundation's public recursive gateway. */
const DEFAULT_FALLBACK_GATEWAYS = 'https://trustless-gateway.link'

/**
 * Trustless gateway origins tried after every provider the routers list. A
 * recursive gateway fetches from IPFS peers that a browser cannot reach,
 * which is where most DNSLink sites are stored. Set the variable to an empty
 * string to use listed providers only.
 *
 * @see https://docs.ipfs.tech/concepts/public-utilities/#public-ipfs-gateways
 */
export const FALLBACK_GATEWAYS: readonly string[] = (
  (import.meta.env.VITE_FALLBACK_GATEWAYS as string | undefined) ??
  DEFAULT_FALLBACK_GATEWAYS
)
  .split(',')
  .map((gateway) => gateway.trim().replace(/\/$/, ''))
  .filter((gateway) => gateway !== '')

/**
 * The largest piece the gateway downloads and checks, in bytes. Set
 * `VITE_MAX_PIECE_BYTES` for another limit. Unset, the loader's own 2 GiB applies.
 */
export const MAX_PIECE_BYTES: number | undefined =
  import.meta.env.VITE_MAX_PIECE_BYTES == null
    ? undefined
    : Number(import.meta.env.VITE_MAX_PIECE_BYTES)

/**
 * The Filecoin API that finds the storage providers of a piece. Set
 * `VITE_FILECOIN_API` for another deployment.
 *
 * @see https://api.filecoin.io/docs
 */
export const FILECOIN_API: string =
  (import.meta.env.VITE_FILECOIN_API as string | undefined) ??
  'https://api.filecoin.io'
