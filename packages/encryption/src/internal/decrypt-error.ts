/**
 * Mapping FEE, Keysmith, inner CAR, and stream failures into safe
 * {@link DecryptError}s. Kept out of `envelope.ts` so `archive.ts` doesn't
 * pull encryption, key resolvers, or CAR packing into its module graph.
 *
 * @module
 */

import * as fee from 'filecoin-encryption-envelope'
import { errorCode } from '../errors.ts'
import { NOT_ENCRYPTED } from './constants.ts'
import { DecryptError, EncryptionError } from './error-classes.ts'
import { format1Message } from './format1.ts'

const TRUNCATED =
  'The encrypted upload is incomplete (the download was probably interrupted); fetch it again'

/** Any other error, such as a sink's ENOSPC: only its code in the message, the original as the cause. */
const decryptFailed = (error: unknown): DecryptError =>
  new DecryptError('decrypt-failed', `Decryption failed: ${errorCode(error)}`, {
    cause: error,
  })

/**
 * Any error from decrypting or unpacking, as a {@link DecryptError} whose
 * message names nothing from inside the envelope. This package's own errors
 * keep their code and message, whether FEE wrapped them or not. Any other
 * error, such as a wallet that refused to sign or a sink's `ENOSPC`, becomes
 * `decrypt-failed` with only its code in the message and the original as
 * `cause`.
 *
 * @param error - Any thrown value.
 */
export function toDecryptError(error: unknown): DecryptError {
  if (error instanceof DecryptError) return error
  // FEE wraps whatever a key resolver throws: classify the resolver's own error.
  if (error instanceof fee.errors.KeyResolutionError) {
    const { cause } = error
    if (cause instanceof EncryptionError) return toDecryptError(cause)
    const format1 = format1Message(cause)
    if (format1 != null) return new DecryptError('format-1', format1)
    return decryptFailed(cause)
  }
  if (error instanceof fee.errors.AuthenticationError) {
    return new DecryptError(
      'wrong-key-or-modified',
      'Wrong key, or the encrypted upload was modified'
    )
  }
  if (error instanceof fee.errors.InvalidPlaintextLengthError) {
    return new DecryptError(
      'wrong-key-or-modified',
      'The encrypted upload does not match its header'
    )
  }
  // More bytes than the header declares is not a cut download.
  if (error instanceof fee.errors.ExcessCiphertextError) {
    return new DecryptError(
      'wrong-key-or-modified',
      'The encrypted upload is longer than its header declares'
    )
  }
  // Fewer bytes than the header declares, or a final chunk too short for its tag in an envelope that declares no length, is a cut download, worth fetching again.
  // FEE throws the base class past its 64 GiB limit too: decrypt tells that apart with pastLimit.
  if (error instanceof fee.errors.InvalidCiphertextLengthError)
    return new DecryptError('truncated', TRUNCATED)
  // A range response that ended early: the stored upload is fine, so a retry can work.
  if (error instanceof fee.errors.InvalidSourceLengthError) {
    return new DecryptError(
      'incomplete-download',
      'The download ended early; try again'
    )
  }
  // A Grant or share can wrap any 32 bytes, including ones FEE refuses as a key.
  if (error instanceof fee.errors.InvalidKeyError) {
    return new DecryptError(
      'damaged-link',
      'The Grant or share holds an unusable key'
    )
  }
  if (error instanceof EncryptionError) {
    return new DecryptError(error.code, error.message)
  }
  // Encrypted with a scheme this version doesn't read, such as FEE's one-shot AES-GCM, or not a FEE envelope at all.
  // A format 1 upload is a valid envelope whose labels fail later, in the key resolver.
  if (
    error instanceof fee.errors.UnsupportedSchemeError ||
    error instanceof fee.errors.MalformedEnvelopeError
  )
    return new DecryptError('not-encrypted', NOT_ENCRYPTED)
  // WebCrypto failed: nothing is wrong with the envelope.
  if (error instanceof fee.errors.CryptoOperationError)
    return decryptFailed(error)
  if (error instanceof fee.errors.EnvelopeError) {
    // FEE's own messages describe the envelope, never the plaintext.
    return new DecryptError('malformed-envelope', error.message)
  }
  return decryptFailed(error)
}
