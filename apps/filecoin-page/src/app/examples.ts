/**
 * Stored content to try, and where an address opens. The home page and the
 * help page link to the same examples.
 *
 * @module
 */

import {
  contentUrl,
  dnslinkUrl,
  originUrl,
  parseAddressInput,
} from '../shared/address.ts'
import { LEGACY_PIECE_MESSAGE } from '../shared/piece.ts'
import { SHARE_PATH } from '../shared/protocol.ts'

/**
 * One address of each kind the gateway opens. The folder is a showcase with
 * one file for every viewer, stored on Filecoin, and the rest is public
 * content on Filecoin and IPFS providers.
 */
export const EXAMPLES = {
  folder: 'bafybeie4wfbrdssutjdqosorlg362wmfihb7hc6eyhnvzovl4ixtay72ne',
  website: 'peerpad.net',
  image: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
  video: 'bafybeigagd5nmnn2iys2f3doro7ydrevyr2mzarwidgadawmamiteydbzi',
} as const

/**
 * Where an address opens on this site, or `undefined` when it is not one.
 *
 * @param address - A CID, a PieceCID, a DNSLink name, or a share link.
 * @throws {RangeError} For a legacy PieceCID v1, or a CID too long for a subdomain.
 */
export function addressUrl(address: string): string | undefined {
  const parsed = parseAddressInput(address, location.host)
  if (parsed == null) return undefined
  const { host, protocol } = location
  if (parsed.kind === 'dnslink')
    return dnslinkUrl(parsed.domain, host, protocol, parsed.rest)
  if (parsed.kind === 'share')
    return contentUrl(
      parsed.cid,
      host,
      protocol,
      `${SHARE_PATH}#${parsed.fragment}`
    )
  if (parsed.kind === 'legacy-piece') throw new RangeError(LEGACY_PIECE_MESSAGE)
  return originUrl(parsed.cid, host, protocol, parsed.rest)
}
