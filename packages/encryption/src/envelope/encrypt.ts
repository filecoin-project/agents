/**
 * Encrypting an inner CAR into a FEE scheme 2 envelope (`encrypt`,
 * `encryptPlan`, and `wrapOverhead`). Kept apart from decryption and header
 * inspection so readers don't pull CAR packing or write-side key derivation.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/encryption.ts
 * @module
 */

import type { PieceMetadata } from '@filoz/keysmith'
import * as fee from 'filecoin-encryption-envelope'
import {
  emitInnerCar,
  type InnerCarPlan,
  type InputSource,
} from '../car/pack.ts'
import { errorCode } from '../errors.ts'
import { checkGroup } from '../group-key.ts'
import { type ByteSource, guarded, toStream } from '../internal/bytes.ts'
import { CAR_CONTENT_TYPE } from '../internal/constants.ts'
import { EncryptionError } from '../internal/error-classes.ts'
import { type NewPieceKey, newPieceKey, type WriteKeyOptions } from '../keys.ts'

/**
 * The most bytes the envelope and the outer CAR add around a `carBytes` inner
 * CAR: FEE's 16-byte tag per 256 KiB chunk and the outer CAR's link and
 * section per 1 MiB leaf come to about 155 bytes per MiB, plus a few hundred
 * for the headers, plus the group's bytes, which the header carries as they
 * are. A budget for size caps and funds checks, not an exact size.
 *
 * @param carBytes - The inner CAR's length.
 * @param group - The group the upload is written under: the `group` option of the write, or else, for a session, the group of the Grant it writes with (`openGrant`'s `group`). Undefined for none.
 * @throws {EncryptionError} `bad-group` for a group Keysmith refuses.
 */
export function wrapOverhead(carBytes: number, group?: string): number {
  // The header carries the canonical path, whose NFC form can be longer than what the caller passed.
  const groupBytes =
    group == null ? 0 : new TextEncoder().encode(checkGroup(group)).length
  return 4096 + groupBytes + Math.ceil(carBytes / (1024 * 1024)) * 256
}

/** Options for {@link encrypt}. */
export interface EncryptOptions extends WriteKeyOptions {
  /** The inner CAR's exact length: `plan.contentLength`. FEE commits to it, and fails a stream of any other length. */
  contentLength: number
}

/** An encryption in progress. */
export interface Encryption {
  /**
   * The envelope's bytes: the header, then the ciphertext. Read it to the end,
   * or cancel it: the piece key lives in it until then. On an error, discard
   * everything already read.
   */
  envelope: ReadableStream<Uint8Array>
  /** The envelope's public labels. */
  labels: PieceMetadata
  /** `foc/enc`, `foc/gkid`, and `foc/kc`, for every data set this upload is written to. */
  dataSetMetadata: Record<string, string>
}

/** An encryption error, as one safe to print: this package's own as it is, any other as `encrypt-failed` with only its code, and the original as `cause`. */
const encryptFailed = (error: unknown): EncryptionError =>
  error instanceof EncryptionError
    ? error
    : new EncryptionError(
        'encrypt-failed',
        `Encryption failed: ${errorCode(error)}`,
        { cause: error }
      )

/**
 * Encrypt an inner CAR under a fresh piece key, from the owner wallet or a
 * session key's Grant. The key is derived under a fresh salt, so encrypting
 * the same input twice gives different envelopes: stage the result on disk
 * before uploading, so a resume uploads the same bytes. The piece key is
 * zeroed once the envelope stream ends, fails, or is cancelled.
 *
 * @param plaintext - The inner CAR: {@link emitInnerCar}'s bytes.
 * @param options - The credentials, the owner's data sets, the group, and the exact length.
 * @throws {KeyAccessError} When the credentials hold no key to write with.
 * @throws {EncryptionError} `encrypt-failed`, naming only an error code, with the original as `cause`, when the wallet refuses to sign or Keysmith refuses the key it signed for, such as one that doesn't match `foc/kc`. Stream errors are an `InputError` from the plaintext, or the same `encrypt-failed`.
 */
export async function encrypt(
  plaintext: ByteSource,
  options: EncryptOptions
): Promise<Encryption> {
  let key: NewPieceKey
  try {
    key = await newPieceKey(options)
  } catch (error) {
    // A wallet that refused to sign, or a key Keysmith refused, has no code of its own.
    throw encryptFailed(error)
  }
  let pair: ReadableWritablePair<Uint8Array, Uint8Array>
  try {
    pair = fee.encrypt({
      cek: key.cek,
      contentLength: options.contentLength,
      contentType: CAR_CONTENT_TYPE,
      appMetadata: key.labels,
    })
  } catch (error) {
    key.cek.fill(0)
    throw encryptFailed(error)
  }
  let envelope: ReadableStream<Uint8Array>
  try {
    envelope = guarded(
      toStream(plaintext).pipeThrough(pair),
      () => key.cek.fill(0),
      encryptFailed
    )
  } catch (error) {
    // A locked plaintext stream throws here, before the guard owns the key.
    key.cek.fill(0)
    throw encryptFailed(error)
  }
  return { envelope, labels: key.labels, dataSetMetadata: key.dataSetMetadata }
}

/**
 * Encrypt a planned inner CAR: {@link encrypt} over `emitInnerCar(plan, source)`,
 * with the plan's length.
 *
 * @param plan - The result of `planInnerCar`.
 * @param source - The input's bytes, for pass 2.
 * @param options - The credentials, the owner's data sets, and the group.
 */
export function encryptPlan(
  plan: InnerCarPlan,
  source: InputSource,
  options: WriteKeyOptions
): Promise<Encryption> {
  return encrypt(emitInnerCar(plan, source), {
    ...options,
    contentLength: plan.contentLength,
  })
}
