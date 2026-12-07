/**
 * Share links: one encrypted upload, shared with someone who has no key pair.
 *
 * A share is a Keysmith piece Grant: the upload's piece key wrapped to a
 * throwaway key T that the sender makes for the recipient. Nothing flows back
 * from the recipient, so it works for anyone on the web. T's private key
 * travels inside the link (an open link), or as an Access key that the
 * recipient gets by another channel (a restricted link):
 *
 *   <viewer>#v1/<encrypted root CID>&d=<payload>[&k=fak1_<key>]
 *
 * Every value is unpadded base64url. Everything is in the fragment, so no
 * server sees the key. Every link has its own T, so links are independent. A
 * share link can't be revoked.
 *
 * The payload is a plain piece Grant, which `createShare` makes, or a
 * Keysmith Delivery: a piece Grant with its signed claim chain, which can
 * expire. This module reads both and makes plain Grants only. Format 1 links,
 * from filecoin-pin 2.3 and 2.4, fail as `format-1`.
 *
 * The link grammar is the share link viewer's, so a link opens in both or in
 * neither: `d` then `k`, a base32 CID, and base64url that encodes back to the
 * same text.
 *
 * Ported from filecoin-pin's `src/common/share-link.ts` on `feat/encryption-v2`,
 * with the viewer's `src/fragment.ts` grammar and its Delivery handling.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/share-link.ts
 * @see https://github.com/FilOzone/filecoin-encryption-viewer/blob/main/src/fragment.ts
 * @see https://github.com/FilOzone/synapse-sdk/issues/1036
 * @module
 */

export { accessKeyText, parseAccessKey } from './share/access-key.ts'
export {
  type CreatedShare,
  type CreateShareInput,
  createShare,
} from './share/create.ts'
export {
  formatShareLink,
  type ParsedShare,
  parseShareLink,
  type ShareMode,
  shareKey,
} from './share/link.ts'
export { shareKeyResolver, shareOwner } from './share/open.ts'
export {
  ACCESS_KEY_PREFIX,
  FILECOIN_VIEWER_URL,
  isSafeViewerUrl,
  looksLikeShareLink,
  normalizeViewerUrl,
} from './utils.ts'
