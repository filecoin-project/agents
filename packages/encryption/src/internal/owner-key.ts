/**
 * Owner-wallet FEE key resolver, kept apart from session-Grant key resolution
 * so owner-only callers (like a browser wallet unlock screen) don't pull in
 * Grant decoding, `cborg`, or `viem/accounts`.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/group-key.ts
 * @module
 */

import { deriveGroupKey, keyForEnvelope } from '@filoz/keysmith'
import type { EnvelopeInfo } from 'filecoin-encryption-envelope'
import type { Address, Hex } from 'viem'
import { errorCode } from '../errors.ts'
import { checkAddress, type OwnerSigner } from '../group-key.ts'
import { sameAddress } from './bytes.ts'
import {
  DecryptError,
  EncryptionError,
  NotOwnerError,
} from './error-classes.ts'
import { format1Message } from './format1.ts'
import { readLabels } from './labels.ts'

/**
 * The key resolver this package's factories return. It is a FEE
 * `KeyResolver`, and a caller can also call it without a signal, as for a
 * range read with FEE's `decryptRange`. FEE 0.1.2 requires the signal in its
 * own type.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope#resolve-a-key-from-envelope-metadata
 */
export type PieceKeyResolver = (
  info: EnvelopeInfo,
  signal?: AbortSignal
) => Promise<Uint8Array>

/** What {@link ownerKeyResolver} can also take. */
export interface OwnerKeyOptions {
  /**
   * The recorded commitment (`foc/kc`) of the group key an envelope names,
   * or undefined when none is known. Called once an envelope needs a key,
   * with the envelope's owner and group key id. With a commitment the
   * wallet signs once, and Keysmith checks the key against the commitment
   * instead of against a second signature. Read it from the owner's data
   * set metadata.
   */
  commitment?:
    | ((ref: {
        owner: Address
        groupKeyId: Hex
      }) => string | undefined | Promise<string | undefined>)
    | undefined
}

/**
 * A resolver's failure as a coded error, for a caller that calls the resolver
 * itself: this package's own errors as they are, Keysmith's format 1 refusal
 * as `format-1`, and anything else, such as a wallet that refused to sign, as
 * `decrypt-failed` with only its code in the message and the original as
 * `cause`.
 *
 * @internal
 * @param error - Any thrown value.
 */
export function resolverError(error: unknown): EncryptionError {
  if (error instanceof EncryptionError) return error
  const format1 = format1Message(error)
  if (format1 != null) return new DecryptError('format-1', format1)
  return new DecryptError(
    'decrypt-failed',
    `Decryption failed: ${errorCode(error)}`,
    { cause: error }
  )
}

/**
 * A FEE key resolver for the owner wallet: signs for the group key the
 * envelope names and derives the piece key from its labels. Without a
 * commitment it signs twice, to check that the wallet signs the same way
 * each time. With one, from `options.commitment`, it signs once and checks
 * the key against the commitment.
 *
 * `signer` may be a getter, called only once an envelope needs a key, so a
 * caller that may never meet one (`get` on plain content) needs no wallet. A
 * getter that returns undefined fails with a {@link NotOwnerError} that names
 * the envelope's owner and group key.
 *
 * The function it returns hands the envelope's piece key to its caller,
 * which owns it: FEE never zeroes a resolver's key, even one it discards
 * after a cancel. `decrypt`, `decryptToSink`, and `openArchive` zero it. A
 * caller that calls the function itself must zero it. For a range read, call
 * it with the info from FEE's `parse`, pass the key to FEE's `decryptRange`,
 * and zero it in a `finally` once that call settles: FEE imports the key
 * before `decryptRange` resolves. Once FEE's signal aborts, the function
 * asks the wallet for no further signature and returns no key: it throws the
 * signal's reason.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope#resolve-a-key-from-envelope-metadata
 *
 * @param signer - The owner wallet, or a getter for it.
 * @param options - Where the recorded commitment comes from.
 * @throws {DecryptError} `decrypt-failed`, with Keysmith's `commitment-mismatch` as `cause`, when the key doesn't match the commitment: a wrong commitment, or a wallet that signs another way.
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/group-key.ts
 */
export function ownerKeyResolver(
  signer: OwnerSigner | (() => OwnerSigner | undefined),
  options: OwnerKeyOptions = {}
): PieceKeyResolver {
  return async ({ appMetadata }, signal) => {
    const labels = readLabels(appMetadata)
    const { groupKeyId } = labels
    // A cancelled stream asks for no wallet and no signature.
    signal?.throwIfAborted()
    const wallet = typeof signer === 'function' ? signer() : signer
    // Before a not-owner message could repeat it: a private key pasted for the address must not land there.
    if (wallet != null) checkAddress(wallet.address, 'owner')
    // `foc/own` is optional in Keysmith: without it, the upload is read as the wallet's, as session mode and `createShare` read it. filecoin-pin's owner resolver refuses it instead.
    const owner = labels.owner ?? wallet?.address
    if (
      wallet == null ||
      owner == null ||
      !sameAddress(owner, wallet.address)
    ) {
      throw new NotOwnerError(
        owner ?? 'an unnamed owner',
        groupKeyId,
        wallet == null
          ? undefined
          : `the owner wallet in use is ${wallet.address.toLowerCase()}`
      )
    }
    // Keysmith signs twice to check that the wallet is deterministic: a cancel after the first signature stops the second.
    const signing: OwnerSigner =
      signal == null
        ? wallet
        : {
            address: wallet.address,
            signTypedData: async (args) => {
              signal.throwIfAborted()
              return await wallet.signTypedData(args)
            },
          }
    let groupKey: Uint8Array
    try {
      const commitment = await options.commitment?.({
        owner: wallet.address,
        groupKeyId: groupKeyId as Hex,
      })
      signal?.throwIfAborted()
      ;({ groupKey } = await deriveGroupKey(
        signing,
        { owner: wallet.address, groupKeyId },
        commitment == null ? {} : { commitment }
      ))
    } catch (error) {
      throw signal?.aborted === true ? signal.reason : resolverError(error)
    }
    try {
      // FEE drops a key that arrives after a cancel without zeroing it, so none is returned.
      signal?.throwIfAborted()
      return keyForEnvelope(groupKey, appMetadata)
    } catch (error) {
      throw signal?.aborted === true ? signal.reason : resolverError(error)
    } finally {
      groupKey.fill(0)
    }
  }
}
