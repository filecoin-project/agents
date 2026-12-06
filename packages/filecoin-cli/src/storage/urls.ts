import { calibration, mainnet } from '@filoz/synapse-core/chains'
import { createPieceUrlPDP } from '@filoz/synapse-core/piece'
import type { Network } from '../network.ts'
import type { Resource } from '../state/resources.ts'

/**
 * filecoin-api retrieval URLs for stored content. Each redirects to where the
 * content can be fetched; filecoin-api never proxies the bytes.
 *
 * @see ../../../../docs/filecoin/retrieval.md
 */
export type RetrievalUrls = {
  /** Exact stored bytes: `/get/<pieceCid>` redirects to a provider's `/public/<pieceCid>`. */
  piece: string
  /**
   * Content a browser renders: `/get/<rootCid>?browser=true` redirects a
   * folder to inbrowser.link, and `/get/<pieceCid>?browser=true` redirects a
   * file to a provider's `/public/<pieceCid>`. Absent for an encrypted
   * upload, which a browser would show only as ciphertext.
   */
  browser?: string
}

/** Network of a chain ID saved in local state. */
function networkOf(chainId: string): Network {
  if (chainId === mainnet.id.toString()) return 'mainnet'
  if (chainId === calibration.id.toString()) return 'calibration'
  throw new Error(`Unknown chain ID ${chainId}.`)
}

/** filecoin-api `/get/{cid}` URL on `network`. */
export function getUrl(
  apiUrl: string,
  network: Network,
  cid: string,
  browser = false,
  providerId?: string | undefined
): string {
  const url = new URL(
    `get/${encodeURIComponent(cid)}`,
    apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`
  )
  url.searchParams.set('network', network)
  if (browser) url.searchParams.set('browser', 'true')
  if (providerId) url.searchParams.set('provider', providerId)
  return url.toString()
}

/**
 * Build filecoin-api retrieval URLs for a piece and, for folders, its IPFS root.
 * The folder's browser URL names the root CID, so filecoin-api redirects it to
 * inbrowser.link without waiting for its indexer. `providerId` names the
 * provider holding the piece, which filecoin-api redirects to until its indexer
 * has a copy, so a `/public` link works as soon as the provider has parked
 * the piece. `put` adds it only to the links it reports before the commit
 * confirms. A folder's browser URL leaves it out: filecoin-api never looks it up.
 * An encrypted upload gets no browser URL: only a share link opens it.
 *
 * @see ../../../../docs/filecoin/retrieval.md
 */
export function retrievalUrls(options: {
  apiUrl: string
  chainId: string
  pieceCid: string
  rootCid?: string | undefined
  providerId?: string | undefined
  /** An encrypted upload: no browser link. */
  encrypted?: boolean | undefined
}): RetrievalUrls {
  const network = networkOf(options.chainId)
  const piece = getUrl(
    options.apiUrl,
    network,
    options.pieceCid,
    false,
    options.providerId
  )
  if (options.encrypted) return { piece }
  return {
    piece,
    browser: getUrl(
      options.apiUrl,
      network,
      options.rootCid ?? options.pieceCid,
      true,
      options.rootCid ? undefined : options.providerId
    ),
  }
}

/** filecoin-api retrieval URLs for a resource. */
export function resourceUrls(
  resource: Resource,
  apiUrl: string
): RetrievalUrls {
  return retrievalUrls({
    apiUrl,
    chainId: resource.chainId,
    pieceCid: resource.pieceCid,
    rootCid: resource.rootCid,
    encrypted: resource.encrypted,
  })
}

/** `serviceURL` of a resource's first copy, which `filecoin get` reads from. */
function firstServiceUrl(resource: Resource): string {
  const [copy] = resource.copies
  if (!copy) throw new Error(`Resource ${resource.ref} has no stored copies.`)
  return copy.serviceURL
}

/**
 * Curio `/public/<pieceCid>` URL of a resource's first copy. `filecoin get`
 * downloads from it directly, so a download never waits for filecoin-api's
 * indexer.
 *
 * @see https://github.com/filecoin-project/curio/blob/main/documentation/en/curio-market/retrievals.md
 */
export function providerPieceUrl(resource: Resource): string {
  // synapse-core keeps a path in `serviceURL`, with or without a trailing slash.
  return createPieceUrlPDP({
    cid: resource.pieceCid,
    serviceURL: firstServiceUrl(resource),
  })
}

/**
 * Curio `/ipfs/<rootCid>` URL of a resource's first copy, a trustless
 * gateway that returns the DAG as a depth-first CAR. Curio serves it once it
 * has indexed the CAR, shortly after the commit.
 *
 * @see https://github.com/filecoin-project/curio/blob/main/documentation/en/curio-market/retrievals.md
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/
 */
export function providerIpfsUrl(resource: Resource): string {
  if (!resource.rootCid) {
    throw new Error(`Resource ${resource.ref} has no IPFS root.`)
  }
  const base = firstServiceUrl(resource)
  return new URL(
    `ipfs/${resource.rootCid}`,
    base.endsWith('/') ? base : `${base}/`
  ).toString()
}
