/**
 * Zero-dependency protocol constants shared across modules so lightweight
 * entry points (like `utils`, `car`, `archive`, and link parsers) don't need
 * to import `filecoin-encryption-envelope` or `@filoz/keysmith` just to read a
 * fixed format constant.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0120.md
 * @module
 */

/** The envelope's file name in the outer CAR and in piece metadata, so the original name never reaches either. */
export const ENCRYPTED_FILE_NAME = 'encrypted.fee'

/** The envelope's public `content_type`. Readers refuse any other value. */
export const CAR_CONTENT_TYPE = 'application/vnd.ipld.car'

/** FEE scheme 2's plaintext chunk size, as filecoin-pin writes it: 256 KiB. */
export const CHUNK_SIZE = 262_144

/**
 * How many leading bytes of a file to read before `readEnvelopeHeader`:
 * FEE's envelope limit, 1 MiB. filecoin-pin's envelope is about 260 bytes.
 */
export const ENVELOPE_PROBE_BYTES = 1_048_576

/** FEE's AES-256-GCM authentication tag size per chunk, in bytes. */
export const FEE_TAG_SIZE = 16

/** FEE's maximum chunk count (`2^32 - 1`). */
export const FEE_MAX_CHUNK_COUNT = 4_294_967_295

/** FEE's maximum encoded object size (64 GiB), header and chunk tags included. */
export const FEE_MAX_ENCODED_OBJECT_SIZE = 68_719_476_736

/** Why an envelope isn't one this version reads. */
export const NOT_ENCRYPTED =
  'This is not an encrypted upload in the format this version reads'

/**
 * The most onward links a Grant may allow (`maxdepth` in the console link):
 * Keysmith's chain limit (`MAX_CHAIN_LENGTH = 8`) less the root claim. This
 * package defaults to 0, because neither the CLI nor the package delegates
 * onward.
 */
export const MAX_GRANT_DEPTH = 7

/** Data set metadata key of the commitment to the group key, `v2.` and 32 hex digits. */
export const COMMITMENT_KEY = 'foc/kc' as const
