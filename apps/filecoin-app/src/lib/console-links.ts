import { type Address, isAddress } from 'viem'
import * as z from 'zod'
import { isNetwork } from './networks.ts'

/**
 * Match the CLI's Pay console URLs to dashboard routes. Change only the
 * pathname so the router receives the original request and analytics tags.
 * @see https://github.com/filecoin-project/agents/blob/main/packages/filecoin-cli/src/auth/login.ts
 */
export function rewriteConsoleLink({ url }: { url: URL }) {
  switch (url.pathname.replace(/\/$/, '')) {
    case '/console':
      url.pathname = '/dashboard'
      break
    case '/console/setup':
      url.pathname = '/dashboard/setup'
      break
    case '/console/session-keys':
      url.pathname = '/dashboard/session-keys'
      break
  }
  return url
}

/**
 * Check lowercase hex or an EIP-55 checksum before normalizing the key.
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/main/apps/explorer/src/utils/authorizeParam.ts
 */
export function parseLinkAddress(value: string) {
  const address = value.trim()
  if (!isAddress(address, { strict: false })) {
    return { error: 'not-an-address' } as const
  }
  if (!isAddress(address)) return { error: 'bad-checksum' } as const
  return { address: address.toLowerCase() as Address }
}

/** A link must identify the network before the owner can approve or revoke a key. */
export function parseLinkNetwork(value?: string) {
  const network = value?.trim().toLowerCase()
  return isNetwork(network) ? network : null
}

/** Preserve empty revoke values so a malformed request cannot look like a bare page. */
export const revokeSearchSchema = z.object({
  network: z.string().optional(),
  revoke: z.string().optional(),
})

/** Read a CLI logout request, or return null for an ordinary session keys visit. */
export function parseRevokeLink(search: z.infer<typeof revokeSearchSchema>) {
  if (search.revoke === undefined) return null
  const key = parseLinkAddress(search.revoke)
  if (key.error) return key
  const network = parseLinkNetwork(search.network)
  if (!network) return { error: 'no-network' } as const
  return { address: key.address, network }
}
