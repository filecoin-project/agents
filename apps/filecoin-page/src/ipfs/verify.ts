/**
 * Block verification: the gateway never hands on a byte that it has not
 * hashed and compared with the CID that asked for it.
 *
 * @module
 */

import type { CID } from 'multiformats/cid'
import { RetrievalError } from './errors.ts'

/** Multihash code of sha2-256. */
const SHA2_256 = 0x12
/** Multihash code of the identity hash, whose digest is the data itself. */
const IDENTITY = 0x00

/** True when two byte arrays hold the same bytes. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * The bytes an identity CID carries inline, or `undefined` for any other CID.
 *
 * @param cid - The CID.
 */
export function inlineBytes(cid: CID): Uint8Array | undefined {
  return cid.multihash.code === IDENTITY ? cid.multihash.digest : undefined
}

/**
 * Whether {@link verifyBlock} can check blocks of this CID: its hash is sha2-256 or identity.
 *
 * @param cid - The CID.
 */
export function canVerify(cid: CID): boolean {
  return cid.multihash.code === SHA2_256 || cid.multihash.code === IDENTITY
}

/**
 * Check a block against its CID with WebCrypto.
 *
 * @see https://github.com/multiformats/multihash
 *
 * @param cid - The CID the block was asked for by.
 * @param bytes - The block.
 * @throws {RetrievalError} `bad-block` when the hash differs, `unsupported` for a hash other than sha2-256 or identity.
 */
export async function verifyBlock(cid: CID, bytes: Uint8Array): Promise<void> {
  const { code, digest } = cid.multihash
  if (code === SHA2_256) {
    const hash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
    )
    if (!equalBytes(hash, digest))
      throw new RetrievalError('bad-block', 'A block did not match its CID')
    return
  }
  if (code === IDENTITY) {
    if (!equalBytes(bytes, digest))
      throw new RetrievalError('bad-block', 'A block did not match its CID')
    return
  }
  throw new RetrievalError(
    'unsupported',
    `The content uses a hash this gateway cannot check (0x${code.toString(16)})`
  )
}
