/**
 * Opening a share link: verifying a plain piece Grant or a Delivery and
 * resolving its piece key for FEE. Kept apart from share creation so share
 * viewers don't pull `deriveGroupKey` (Argon2), session Grant opening, or
 * `generatePrivateKey`.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#inspecting-before-fetching-a-pieces-labels
 * @module
 */

import {
  type ClaimChain,
  decodeDelivery,
  decodeGrant,
  type Grant,
  inspectDelivery,
  KeysmithError,
  keyForEnvelope,
  openDelivery,
  type PieceMetadata,
  pieceMetadata,
  pieceNode,
  unwrapWith,
} from '@filoz/keysmith'
import { type Address, getAddress, type Hex } from 'viem'
import { expiryText } from '../internal/bytes.ts'
import { ShareLinkError } from '../internal/error-classes.ts'
import { format1Message } from '../internal/format1.ts'
import { readLabels } from '../internal/labels.ts'
import type { PieceKeyResolver } from '../internal/owner-key.ts'
import { addressOf } from '../internal/secp256k1.ts'
import type { ParsedShare } from './link.ts'

/** CBOR major type of a payload's first byte: an array is a Delivery, a map a plain piece Grant. */
const DELIVERY = 4
const GRANT = 5

const damaged = (message: string): ShareLinkError =>
  new ShareLinkError('damaged-link', `${message}; copy the link again`)

const wrongAccessKey = (): ShareLinkError =>
  new ShareLinkError(
    'wrong-access-key',
    'The Access key does not open this share'
  )

const expired = (expires: number): ShareLinkError =>
  new ShareLinkError(
    'share-expired',
    `The share expired at ${expiryText(expires)}; ask its sender for a new link`
  )

const otherUpload = (): ShareLinkError =>
  new ShareLinkError('other-upload', 'This share is for another upload')

/**
 * The labels of the piece a chain ends at: the salt from its final piece
 * link, and the group from the group link above the chain's first piece link.
 * Undefined for a chain that doesn't end at a piece.
 */
function claimedPiece(chain: ClaimChain): PieceMetadata | undefined {
  const last = chain.links.at(-1)?.node
  if (last?.startsWith('piece:') !== true) return undefined
  const first = chain.links.findIndex((link) => link.node.startsWith('piece:'))
  const above = chain.links[first - 1]?.node
  try {
    return pieceMetadata(
      { owner: chain.owner, groupKeyId: chain.groupKeyId },
      {
        salt: last.slice('piece:'.length) as Hex,
        ...(above?.startsWith('group:') === true && {
          group: above.slice('group:'.length),
        }),
      }
    )
  } catch {
    return undefined
  }
}

/**
 * Whether a Delivery opens in full for `labels`: every signature, the
 * wrapped key, and its commitment. Only to classify an error: the key it
 * opens is zeroed, never returned.
 */
async function opensFor(
  T: Hex,
  payload: Uint8Array,
  labels: PieceMetadata
): Promise<boolean> {
  try {
    ;(await openDelivery(T, payload, { piece: labels })).key.fill(0)
    return true
  } catch {
    return false
  }
}

/** A share's payload, opened with T: the shared key and the Grant that names its owner, group key, and node. */
interface OpenedPayload {
  key: Uint8Array
  grant: Grant
}

/**
 * A Delivery that a group's Grant narrowed to the piece, checked without the
 * piece's labels: its signatures, bearer, and expiry verify, and `owner` is
 * the chain's verified owner. Its link to the piece, and its key, are checked
 * once the envelope's labels are known.
 */
interface InspectedPayload {
  owner: Address
}

/**
 * Open a share's payload with T. It checks in the order filecoin-pin and the
 * viewer do: T opens the payload, a Delivery hasn't expired, and only then
 * that the share is for this upload, `piece`, when given.
 *
 * A Delivery is opened with Keysmith's `openDelivery`, so one that opens
 * verifies its signatures once. One that doesn't open is checked with
 * `inspectDelivery`, which needs no piece labels: every signature, every step
 * it can decide, the bearer, and that the Grant names the final claim. So a
 * damaged Delivery is `damaged-link` whatever upload it is checked against,
 * and a Delivery that fails only for `piece` is another upload's when it opens
 * in full for the piece its chain names. Without `piece`, a Delivery with a
 * link that narrows a group to the piece returns its verified owner and no
 * key.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#inspecting-before-fetching-a-pieces-labels
 */
async function openPayload(
  share: ParsedShare,
  T: Hex,
  piece?: PieceMetadata,
  signal?: AbortSignal
): Promise<OpenedPayload | InspectedPayload> {
  const kind = (share.payload[0] ?? 0) >> 5
  let grant: Grant
  let isDelivery = false
  try {
    if (kind === DELIVERY) {
      ;({ grant } = decodeDelivery(share.payload))
      isDelivery = true
    } else if (kind === GRANT) grant = decodeGrant(share.payload)
    else throw new Error('Neither a Delivery nor a Grant')
  } catch (error) {
    // A link from filecoin-pin 2.3 or 2.4 is whole, in a format this version no longer reads.
    const format1 = format1Message(error)
    if (format1 != null) throw new ShareLinkError('format-1', format1)
    // Keysmith refuses a malformed or non-canonical node here, such as `piece:` with no salt.
    throw damaged('The share is not a Keysmith Grant or Delivery')
  }
  // A Grant for a group key or a group opens more than one upload: a share never carries one.
  if (!grant.node.startsWith('piece:'))
    throw damaged('The share is for more than one upload')

  // T is out of the curve's range, as an all-zero key is.
  const bearer = addressOf(T)
  if (bearer == null) throw wrongAccessKey()

  if (!isDelivery) {
    let key: Uint8Array
    try {
      key = await unwrapWith(T, grant)
    } catch (error) {
      // Only a failed unwrap is the wrong key: a Grant whose ephemeral key is off the curve opens with none.
      if (error instanceof KeysmithError && error.code === 'unwrap-failed')
        throw wrongAccessKey()
      throw damaged('The share is not a valid Keysmith Grant')
    }
    if (piece != null && grant.node !== pieceNode(piece)) {
      key.fill(0)
      throw otherUpload()
    }
    return { key, grant }
  }

  let opened: Awaited<ReturnType<typeof openDelivery>>
  try {
    opened = await openDelivery(
      T,
      share.payload,
      piece == null ? {} : { piece }
    )
  } catch {
    // A cancelled stream opens nothing more to find out why.
    signal?.throwIfAborted()
    // Find out why, in the viewer's order: T, every signature and step, the expiry, then the piece.
    let inspected: Awaited<ReturnType<typeof inspectDelivery>>
    try {
      inspected = await inspectDelivery(bearer, share.payload)
    } catch (error) {
      if (error instanceof KeysmithError && error.code === 'wrong-bearer')
        throw wrongAccessKey()
      throw damaged('The share does not verify')
    }
    if (inspected.expired) throw expired(inspected.chain.expires)
    if (piece == null && inspected.uncheckedLinks.length > 0)
      return { owner: getAddress(inspected.owner) }
    // A cancel during the inspection starts no second open.
    signal?.throwIfAborted()
    // Another upload only if the Delivery opens in full for the piece it names, so a damaged one is damaged for every upload.
    const claimed = piece == null ? undefined : claimedPiece(inspected.chain)
    if (claimed != null && (await opensFor(T, share.payload, claimed)))
      throw otherUpload()
    throw damaged('The share does not verify')
  }
  // Keysmith opens an expired chain and says so; a share's expiry is what its sender set, so it is refused.
  if (opened.expired) {
    opened.key.fill(0)
    throw expired(opened.chain.expires)
  }
  return { key: opened.key, grant: opened.grant }
}

/**
 * The wallet the shared upload belongs to, as the share's Grant names it, so a
 * reader can look for providers among that wallet's data sets. It checks T,
 * the expiry, and a Delivery's signatures before any download.
 *
 * A Delivery that a group's Grant narrowed to the piece links to the piece
 * only through the envelope's labels. For one, the owner comes from
 * Keysmith's `inspectDelivery`: verified, but not yet shown to reach the
 * upload. {@link shareKeyResolver} checks that link against the envelope's
 * labels before it returns a key.
 *
 * @param share - The parsed link.
 * @param T - T's private key, from {@link shareKey}.
 * @throws {ShareLinkError} `wrong-access-key`, `share-expired`, `damaged-link`, or `format-1`.
 */
export async function shareOwner(share: ParsedShare, T: Hex): Promise<Address> {
  const opened = await openPayload(share, T)
  if ('owner' in opened) return opened.owner
  opened.key.fill(0)
  return getAddress(opened.grant.owner)
}

/**
 * A FEE key resolver for a share: it checks the envelope's labels, opens the
 * payload with T, checking a Delivery's whole chain against them, and derives
 * the upload's key, checking the envelope's owner, group key, and salt
 * against the share.
 *
 * The function it returns hands the envelope's piece key to its caller,
 * which owns it: FEE never zeroes a resolver's key, even one it discards
 * after a cancel. `decrypt`, `decryptToSink`, and `openArchive` zero it. A
 * caller that calls the function itself must zero it. For a range read, call
 * it with the info from FEE's `parse`, pass the key to FEE's `decryptRange`,
 * and zero it in a `finally` once that call settles: FEE imports the key
 * before `decryptRange` resolves. Once FEE's signal aborts, the function
 * opens nothing more and returns no key: it throws the signal's reason.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope#resolve-a-key-from-envelope-metadata
 *
 * @param share - The parsed link.
 * @param T - T's private key, from {@link shareKey}.
 */
export function shareKeyResolver(share: ParsedShare, T: Hex): PieceKeyResolver {
  return async ({ appMetadata }, signal) => {
    // A format 1 or unlabeled envelope isn't another upload: it is one this version can't read.
    readLabels(appMetadata)
    // A cancelled stream opens nothing.
    signal?.throwIfAborted()
    let opened: OpenedPayload | InspectedPayload
    try {
      opened = await openPayload(
        share,
        T,
        appMetadata as unknown as PieceMetadata,
        signal
      )
    } catch (error) {
      // A share that fails after the cancel is the cancel.
      throw signal?.aborted === true ? signal.reason : error
    }
    // With the piece's labels, every Delivery opens or throws.
    if ('owner' in opened) throw damaged('The share does not verify')
    const { key, grant } = opened
    // FEE drops a key that arrives after a cancel without zeroing it, so none is returned.
    if (signal?.aborted === true) {
      key.fill(0)
      throw signal.reason
    }
    try {
      return keyForEnvelope(key, appMetadata, grant)
    } catch {
      // Keysmith's message is not ours to show.
      throw otherUpload()
    } finally {
      key.fill(0)
    }
  }
}
