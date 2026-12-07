/**
 * Block verification: the gateway never hands on a byte that it has not
 * hashed and compared with the CID that asked for it.
 *
 * @module
 */

import {
  type Cid,
  canVerifyBlock,
  equalBytes,
  inlineBlockBytes,
  verifyBlock as verifyUnixfsBlock,
} from '@filecoin-project/unixfs/cid'
import { UnixFSError } from '@filecoin-project/unixfs/errors'
import { RetrievalError } from './errors.ts'

export {
  canVerifyBlock as canVerify,
  equalBytes,
  inlineBlockBytes as inlineBytes,
}

/**
 * Check a block against its CID via `@filecoin-project/unixfs`.
 *
 * @see https://github.com/multiformats/multihash
 *
 * @param cid - The CID the block was asked for by.
 * @param bytes - The block.
 * @throws {RetrievalError} `bad-block` when the hash differs, `unsupported` for a hash other than sha2-256 or identity.
 */
export async function verifyBlock(cid: Cid, bytes: Uint8Array): Promise<void> {
  try {
    await verifyUnixfsBlock(cid, bytes)
  } catch (error) {
    if (error instanceof UnixFSError) {
      if (error.code === 'block-mismatch') {
        throw new RetrievalError('bad-block', 'A block did not match its CID')
      }
      throw new RetrievalError(
        'unsupported',
        `The content uses a hash this gateway cannot check (0x${cid.multihash.code.toString(16)})`
      )
    }
    throw error
  }
}
