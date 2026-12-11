/**
 * Creating share links: wrapping an upload's piece key to a fresh throwaway
 * key T from the owner wallet or a session key's Grants.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/share-link.ts
 * @module
 */

import type { CidInput } from '@filecoin-project/unixfs/cid'
import {
  deriveGroupKey,
  encodeGrant,
  grantDescriptor,
  keyForEnvelope,
  type PieceMetadata,
  pieceNode,
  publicKeyOf,
  wrapTo,
} from '@filoz/keysmith'
import type { Address, Hex } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { errorCode } from '../errors.ts'
import { checkAddress } from '../group-key.ts'
import { sameAddress } from '../internal/bytes.ts'
import { EncryptionError, NotOwnerError } from '../internal/error-classes.ts'
import { readLabels } from '../internal/labels.ts'
import { type Credentials, grantForPiece, openSessionGrants } from '../keys.ts'
import { FILECOIN_VIEWER_URL, normalizeViewerUrl } from '../utils.ts'
import { accessKeyText } from './access-key.ts'
import { formatShareLink, type ShareMode } from './link.ts'

/** What {@link createShare} needs. */
export interface CreateShareInput {
  /** The sender's credentials: the owner wallet, or a session key's Grants. */
  sender: Credentials
  /** The encrypted root CID. */
  rootCid: CidInput
  /** The upload's envelope labels: they name its owner, group key, and salt. */
  labels: PieceMetadata
  /** Whether the link carries its Access key. */
  mode: ShareMode
  /** The viewer's URL. Defaults to {@link FILECOIN_VIEWER_URL}. */
  viewer?: string | undefined
  /**
   * For the owner wallet: the group key's recorded commitment (`foc/kc`).
   * With it the wallet signs once and the key is checked against it.
   * Without it the wallet signs twice.
   */
  commitment?: string | undefined
}

/** A share link, and its Access key for a restricted link. */
export interface CreatedShare {
  /** The link. An open link carries T's private key in its fragment. */
  link: string
  /** The Access key to send by another channel (restricted mode only). */
  accessKey?: string
}

/**
 * Make a share link for one upload, wrapped to a fresh key T. Read `labels`
 * from the upload's header with `readAuthenticatedHeader` (or
 * `readEnvelopeHeader` after checking blocks against their CIDs): a dishonest
 * gateway could return another upload's header. Every key it derives or opens
 * is zeroed before it returns.
 *
 * @param input - The sender, the upload, and the mode.
 * @throws {ShareLinkError} `bad-viewer-url` for an unsafe or malformed viewer URL, before any key is derived or signed.
 * @throws {NotOwnerError} When the sender holds no key for the upload.
 * @throws {GrantError} When no Grant reaches the upload's group.
 * @throws {EncryptionError} `bad-address` for an owner address that isn't one, before the wallet is asked to sign. `share-failed`, naming only an error code, with the original as `cause`, when the wallet refuses to sign or Keysmith refuses a key.
 */
export async function createShare(
  input: CreateShareInput
): Promise<CreatedShare> {
  const viewer = normalizeViewerUrl(input.viewer ?? FILECOIN_VIEWER_URL)
  const { labels, sender } = input
  const view = readLabels(labels)
  if ('owner' in sender) checkAddress(sender.owner.address, 'owner')
  const T = generatePrivateKey()
  let payload: Uint8Array
  try {
    payload = await sharePayload(input, view, T)
  } catch (error) {
    // A wallet that refused to sign, or a key Keysmith refused, has no code of its own.
    if (error instanceof EncryptionError) throw error
    throw new EncryptionError(
      'share-failed',
      `Creating the share failed: ${errorCode(error)}`,
      { cause: error }
    )
  }

  if (input.mode === 'open')
    return { link: formatShareLink(viewer, input.rootCid, payload, T) }
  return {
    link: formatShareLink(viewer, input.rootCid, payload),
    accessKey: accessKeyText(T),
  }
}

/** The share's payload: the upload's piece key, derived from the sender's credentials, wrapped to T. Every key is zeroed before it returns. */
async function sharePayload(
  input: CreateShareInput,
  view: ReturnType<typeof readLabels>,
  T: Hex
): Promise<Uint8Array> {
  const { labels, sender } = input
  let pieceKey: Uint8Array
  let owner: Address
  if ('owner' in sender) {
    owner = sender.owner.address
    // `foc/own` is optional in Keysmith: without it, the upload is read as the sender's, as filecoin-pin's createShare reads it.
    if (view.owner != null && !sameAddress(view.owner, owner)) {
      throw new NotOwnerError(
        view.owner,
        view.groupKeyId,
        `the owner wallet in use is ${owner.toLowerCase()}`
      )
    }
    const { groupKey } = await deriveGroupKey(
      sender.owner,
      { owner, groupKeyId: view.groupKeyId },
      input.commitment == null ? {} : { commitment: input.commitment }
    )
    try {
      pieceKey = keyForEnvelope(groupKey, labels)
    } finally {
      groupKey.fill(0)
    }
  } else {
    const grants = await openSessionGrants(sender.session)
    try {
      const picked = grantForPiece(grants, labels, sender.session)
      owner = picked.owner
      pieceKey = keyForEnvelope(picked.key, labels, picked.grant)
    } finally {
      for (const g of grants) g.key.fill(0)
    }
  }
  try {
    const ref = { owner: view.owner ?? owner, groupKeyId: view.groupKeyId }
    return encodeGrant(
      await wrapTo(
        publicKeyOf(T),
        pieceKey,
        grantDescriptor(ref, pieceNode(labels))
      )
    )
  } finally {
    pieceKey.fill(0)
  }
}
