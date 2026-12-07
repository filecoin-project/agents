/**
 * Open an encrypted upload with its owner's wallet. This runs only on the
 * apex, `filecoin.page/unlock/{cid}`: a stored site on a content origin can
 * run its own script, and it must not be the page that asks for the
 * signature that roots every key of a group key.
 *
 * The page fetches the envelope itself and checks every block, so what the
 * wallet signs for is what the CID holds. The owner signs `GroupKey` twice,
 * the piece key opens the upload's metadata, which proves the key against
 * the envelope's chunk tags, and the page then writes an ordinary share
 * link for the root CID's origin. Everything after that is the share path.
 *
 * Nothing here draws a screen, so the tests run it in Node.js.
 *
 * @see https://github.com/filecoin-project/agents/blob/main/docs/filecoin/encryption.md
 * @module
 */

import { openArchive } from '@filecoin-project/encryption/archive'
import {
  type EnvelopeHeader,
  ownerKeyResolver,
  readEnvelopeHeader,
} from '@filecoin-project/encryption/envelope'
import { errorCode } from '@filecoin-project/encryption/errors'
import {
  type DataSetInfo,
  validGroupKeys,
} from '@filecoin-project/encryption/group-key'
import { createShare } from '@filecoin-project/encryption/share'
import { ENCRYPTED_FILE_NAME } from '@filecoin-project/encryption/utils'
import type { CID } from 'multiformats/cid'
import type { Gateway, TreeEntry } from '../ipfs/gateway.ts'
import type { RememberingSigner } from './wallet.ts'

/** Bytes of the envelope read up front: its header and, for a small upload, all of its metadata. */
const HEAD_BYTES = 256 * 1024

/** A read from the envelope with range requests, as `openArchive` takes it. */
type EnvelopeSource = Exclude<Parameters<typeof openArchive>[0], Uint8Array>

/** Why an upload can't be opened with a wallet. */
export type UnlockErrorCode =
  /** The CID holds no encrypted upload. */
  | 'not-encrypted'
  /** The root holds more than the envelope, so a stored script could share the origin the key goes to. */
  | 'not-bare'
  /** The wallet holds no account that owns the upload. */
  | 'not-owner'
  /** The person declined in the wallet. */
  | 'declined'
  /** The wallet signs the same message differently each time, so no key can be derived from it. */
  | 'not-deterministic'
  /** A smart contract wallet answered with something that isn't an ECDSA signature. */
  | 'not-ecdsa'
  /** The derived key does not open the upload. */
  | 'wrong-key'
  /** Anything else, such as a provider that failed. */
  | 'failed'

/** A failure to open an upload with a wallet. Its message names nothing from inside the envelope. */
export class UnlockError extends Error {
  override name = 'UnlockError'
  readonly code: UnlockErrorCode

  /**
   * @param code - Why.
   * @param message - What the page shows.
   * @param options - The cause.
   */
  constructor(code: UnlockErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** An encrypted upload found under a root CID, ready for the wallet. */
export interface OwnedUpload {
  /** The root CID. */
  cid: CID
  /** Where the envelope is under the root: `[]` for the root itself, or `['encrypted.fee']`. */
  path: string[]
  /** The envelope's public header. Unauthenticated until the key opens the upload. */
  header: EnvelopeHeader
  /** The envelope, read through the gateway. */
  source: EnvelopeSource
}

/**
 * The envelope of a root as a random-access source over the gateway. The
 * first bytes are read once and kept.
 */
async function gatewaySource(
  gateway: Gateway,
  cid: CID,
  path: string[],
  size: number
): Promise<{ source: EnvelopeSource; head: Uint8Array }> {
  const read = async (
    offset: number,
    length: number,
    signal?: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> => {
    const opened = await gateway.open(cid, path, {
      range: { first: offset, last: offset + length - 1 },
      ...(signal == null ? {} : { signal }),
    })
    if (!('body' in opened))
      throw new UnlockError('not-encrypted', 'The encrypted file is missing')
    return opened.body
  }
  const head = new Uint8Array(
    await new Response(await read(0, Math.min(size, HEAD_BYTES))).arrayBuffer()
  )
  return {
    head,
    source: {
      size,
      openRange(offset, length, signal) {
        if (offset + length <= head.length)
          return Promise.resolve(
            new Response(head.subarray(offset, offset + length))
              .body as ReadableStream<Uint8Array>
          )
        return read(offset, length, signal)
      },
    },
  }
}

/**
 * Find the encrypted upload under a root CID and read its header. The root
 * must be the envelope alone: the file itself, or a folder that holds only
 * {@link ENCRYPTED_FILE_NAME}. Any other entry could be a web page whose
 * script runs on the root's origin, where the share link goes.
 *
 * @param gateway - A verifying gateway.
 * @param cid - The root CID.
 * @param signal - Stops the reads.
 * @throws {UnlockError} `not-encrypted` or `not-bare`.
 * @throws {RetrievalError} When the content can't be fetched.
 */
export async function findUpload(
  gateway: Gateway,
  cid: CID,
  signal?: AbortSignal
): Promise<OwnedUpload> {
  let path: string[] = []
  const root = await gateway.stat(cid, [], signal)
  if (root.kind === 'directory') {
    const listed: TreeEntry[] = []
    // The listing has to end on its own, untruncated: a partial one that yielded one entry
    // says nothing about the entries it left out.
    let complete = false
    const listing = gateway.tree(cid, [], signal)
    for (;;) {
      const step = await listing.next()
      if (step.done === true) {
        complete = !step.value
        break
      }
      listed.push(...step.value)
      // Two entries are enough to refuse the root.
      if (listed.length > 1) {
        await listing.return(true)
        break
      }
    }
    const holds = listed.some((entry) => entry.path === ENCRYPTED_FILE_NAME)
    const [only] = listed
    if (
      !complete ||
      listed.length !== 1 ||
      only?.path !== ENCRYPTED_FILE_NAME ||
      only.kind !== 'file'
    )
      throw new UnlockError(
        holds ? 'not-bare' : 'not-encrypted',
        holds
          ? complete
            ? `This folder holds other files beside ${ENCRYPTED_FILE_NAME}. A wallet opens only an upload stored on its own. Use its share link instead.`
            : `This folder could not be listed in full, so it may hold other files beside ${ENCRYPTED_FILE_NAME}. Use its share link instead.`
          : 'This CID holds no encrypted upload'
      )
    path = [ENCRYPTED_FILE_NAME]
  }
  const stat = path.length === 0 ? root : await gateway.stat(cid, path, signal)
  if (stat.kind !== 'file' || stat.size === 0)
    throw new UnlockError('not-encrypted', 'This CID holds no encrypted upload')
  const { source, head } = await gatewaySource(gateway, cid, path, stat.size)
  let header: EnvelopeHeader | undefined
  try {
    header = await readEnvelopeHeader(head)
  } catch (error) {
    throw new UnlockError(
      'not-encrypted',
      'This upload uses an older format that a wallet cannot open here',
      { cause: error }
    )
  }
  if (header == null)
    throw new UnlockError('not-encrypted', 'This CID holds no encrypted upload')
  return { cid, path, header, source }
}

/** The codes along an error's chain of causes: `errorCode` of each, and its own `code`. */
function codes(error: unknown): string[] {
  const out: string[] = []
  let next: unknown = error
  for (let depth = 0; next != null && depth < 8; depth++) {
    out.push(errorCode(next))
    const { code } = next as { code?: unknown }
    // This package's errors and Keysmith's carry a string code, and EIP-1193's a number.
    if (typeof code === 'string' || typeof code === 'number')
      out.push(String(code))
    next = (next as { cause?: unknown }).cause
  }
  return out
}

/**
 * Whether an error, or one of its causes, carries `code`.
 *
 * @param error - Any thrown value.
 * @param code - A code such as Keysmith's `commitment-mismatch`.
 */
export const hasCode = (error: unknown, code: string): boolean =>
  codes(error).some((seen) => seen.includes(code))

/**
 * The page's message for a failure to open an upload with a wallet.
 *
 * @param error - What the open threw.
 */
export function toUnlockError(error: unknown): UnlockError {
  if (error instanceof UnlockError) return error
  const seen = codes(error)
  const has = (part: string): boolean =>
    seen.some((code) => code.includes(part))
  // EIP-1193's code for a request the person refused, and viem's name for it.
  if (seen.includes('4001') || has('UserRejectedRequestError'))
    return new UnlockError(
      'declined',
      'The signature was declined in the wallet',
      {
        cause: error,
      }
    )
  if (has('not-owner') || has('NotOwnerError'))
    return new UnlockError(
      'not-owner',
      'This wallet account does not own the upload. Switch to the account that uploaded it.',
      { cause: error }
    )
  if (has('non-deterministic-signer'))
    return new UnlockError(
      'not-deterministic',
      'This wallet signed the same message two different ways, so no key can come from its signature. Use a wallet that signs with RFC 6979, such as MetaMask or a Ledger.',
      { cause: error }
    )
  if (has('invalid-signature'))
    return new UnlockError(
      'not-ecdsa',
      'This wallet is a smart contract wallet. Only a wallet with its own private key can open an encrypted upload.',
      { cause: error }
    )
  if (
    has('wrong-key-or-modified') ||
    has('commitment-mismatch') ||
    has('not-metadata-first')
  )
    return new UnlockError(
      'wrong-key',
      'The key from this wallet does not open the upload',
      { cause: error }
    )
  return new UnlockError(
    'failed',
    error instanceof Error ? error.message : 'The upload could not be opened',
    { cause: error }
  )
}

/** The networks whose data sets can record an owner's commitment. */
const NETWORKS = ['mainnet', 'calibration'] as const
/** Pages of an owner's data sets read on each network, 200 each. */
const MAX_PAGES = 5
/** Milliseconds the lookup may take before the wallet signs twice instead. */
const LOOKUP_MS = 4000

/** One data set as the Filecoin API lists it. */
interface ApiDataSet {
  dataSetId: string
  metadata: Record<string, unknown> | null
  deleted: boolean | null
}

/**
 * The commitment (`foc/kc`) that the owner's data sets record for a group
 * key, from the Filecoin API's copy of the chain. Mainnet and calibration
 * are both read, because the same group key can hold data sets on either.
 * Undefined when no valid group key matches, when the networks disagree, or
 * when the API doesn't answer in time: the wallet then signs twice.
 *
 * The value is a hint. Keysmith checks the derived key against it, and a
 * wrong one fails as `commitment-mismatch`, after which
 * {@link shareWithOwner} asks for the second signature instead.
 *
 * @param api - The Filecoin API's base URL.
 * @param owner - The owner's address.
 * @param groupKeyId - The envelope's `foc/gkid`.
 * @param options - A `fetch` for tests, and a signal.
 * @see https://api.filecoin.io/docs
 */
export async function findCommitment(
  api: string,
  owner: string,
  groupKeyId: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {}
): Promise<string | undefined> {
  const get = options.fetch ?? fetch
  const signal = AbortSignal.any([
    AbortSignal.timeout(LOOKUP_MS),
    ...(options.signal == null ? [] : [options.signal]),
  ])
  const onNetwork = async (network: string): Promise<string | undefined> => {
    const dataSets: DataSetInfo[] = []
    let cursor: string | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`/v1/${network}/data-sets`, api)
      url.searchParams.set('owner', owner.toLowerCase())
      url.searchParams.set('limit', '200')
      if (cursor != null) url.searchParams.set('cursor', cursor)
      const response = await get(url, { signal })
      if (!response.ok) return undefined
      const body = (await response.json()) as {
        data?: ApiDataSet[]
        nextCursor?: string | null
      }
      for (const item of body.data ?? []) {
        const metadata: Record<string, string> = {}
        for (const [key, value] of Object.entries(item.metadata ?? {}))
          if (typeof value === 'string') metadata[key] = value
        dataSets.push({
          dataSetId: BigInt(item.dataSetId),
          metadata,
          isLive: item.deleted !== true,
        })
      }
      cursor = body.nextCursor ?? null
      if (cursor == null) break
    }
    return validGroupKeys(dataSets).find((key) => key.groupKeyId === groupKeyId)
      ?.commitment
  }
  const found = await Promise.all(
    NETWORKS.map((network) => onNetwork(network).catch(() => undefined))
  )
  const recorded = new Set(found.filter((value) => value != null))
  return recorded.size === 1 ? [...recorded][0] : undefined
}

/**
 * Open an upload with its owner's wallet and write a share link for it.
 * With the group key's commitment the wallet signs `GroupKey` once, and
 * Keysmith checks the key against the commitment. Without one, or when the
 * key doesn't match it, the wallet signs twice and Keysmith compares the
 * signatures. The key it gives must open the upload's metadata before any
 * link is written: the header is not authenticated, and a header copied
 * from another upload, with that upload's salt, would otherwise give out
 * that upload's key.
 *
 * @param upload - The upload, from {@link findUpload}.
 * @param signer - The owner's wallet, from `rememberSignatures`, so the share link costs no signature of its own.
 * @param viewer - Where the link opens: the root CID's own share address.
 * @param commitment - The group key's recorded commitment, from {@link findCommitment}.
 * @returns An open share link, with its key in the fragment.
 * @throws {UnlockError} With a code for each failure the page explains.
 */
export async function shareWithOwner(
  upload: OwnedUpload,
  signer: RememberingSigner,
  viewer: string,
  commitment?: string
): Promise<string> {
  const { owner } = upload.header.view
  if (owner != null && owner.toLowerCase() !== signer.address.toLowerCase())
    throw new UnlockError(
      'not-owner',
      `This upload belongs to ${owner}. Switch to that account in your wallet.`
    )
  const open = async (recorded: string | undefined): Promise<string> => {
    signer.asks = recorded == null ? 2 : 1
    const archive = await openArchive(
      upload.source,
      ownerKeyResolver(signer, { commitment: () => recorded })
    )
    archive.close()
    const { link } = await createShare({
      sender: { owner: signer },
      rootCid: upload.cid,
      labels: upload.header.labels,
      mode: 'open',
      viewer,
      commitment: recorded,
    })
    return link
  }
  try {
    try {
      return await open(commitment)
    } catch (error) {
      // A commitment that doesn't match: the API's copy is wrong, or the wallet signed
      // another way. A second signature tells the two apart.
      if (commitment == null || !hasCode(error, 'commitment-mismatch'))
        throw error
      return await open(undefined)
    }
  } catch (error) {
    throw toUnlockError(error)
  }
}
