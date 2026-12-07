/**
 * The envelope: FEE scheme 2 around the inner CAR, as filecoin-pin writes it.
 *
 * - The protected header's `content_type` is `application/vnd.ipld.car`, and
 *   a reader refuses any other value.
 * - `app_metadata` holds Keysmith's piece labels: `foc/v`, `foc/own`,
 *   `foc/gkid`, `foc/group`, `foc/salt`.
 * - `plaintext_length` is always written, so a reader detects truncation.
 * - Chunks are FEE's default 256 KiB.
 * - The envelope is uploaded as one UnixFS file named `encrypted.fee`.
 *
 * Nothing about the plaintext (names, sizes, the root CID) is in the public
 * header. Every error this module raises is safe to print.
 *
 * Ported from filecoin-pin's `src/common/encryption.ts` and
 * `src/common/ipfs-get.ts` on `feat/encryption-v2`.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/encryption.ts
 * @see https://github.com/filecoin-project/FIPs/pull/1294
 * @module
 */

export type { KeyResolver } from 'filecoin-encryption-envelope'
export {
  type DecryptOptions,
  type DecryptToSinkOptions,
  decrypt,
  decryptToSink,
  readAuthenticatedHeader,
} from './envelope/decrypt.ts'
export {
  type Encryption,
  type EncryptOptions,
  encrypt,
  encryptPlan,
  wrapOverhead,
} from './envelope/encrypt.ts'
export {
  type EnvelopeHeader,
  isEnvelope,
  readEnvelopeHeader,
} from './envelope/header.ts'
export {
  CAR_CONTENT_TYPE,
  CHUNK_SIZE,
  ENCRYPTED_FILE_NAME,
  ENVELOPE_PROBE_BYTES,
} from './internal/constants.ts'
export { toDecryptError } from './internal/decrypt-error.ts'
export {
  type OwnerKeyOptions,
  ownerKeyResolver,
  type PieceKeyResolver,
} from './internal/owner-key.ts'
export {
  type Credentials,
  credentialKeyResolver,
  grantKeyResolver,
  type SessionCredentials,
  type WriteKeyOptions,
} from './keys.ts'
