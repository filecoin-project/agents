/**
 * Reading an envelope's unauthenticated public header (`readEnvelopeHeader` and
 * `isEnvelope`). Kept apart from encryption, decryption, and key resolvers so
 * header probes never pull in CAR packing, unpacking, or `viem`.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/ipfs-get.ts
 * @module
 */

import {
  type PieceMetadata,
  type PieceMetadataView,
  readPieceMetadata,
} from '@filoz/keysmith'
import * as fee from 'filecoin-encryption-envelope'
import { CAR_CONTENT_TYPE } from '../internal/constants.ts'
import { DecryptError } from '../internal/error-classes.ts'
import { format1Message } from '../internal/format1.ts'

/** An envelope's public header, as a reader sees it before it has a key. Unauthenticated. */
export interface EnvelopeHeader {
  /** Keysmith's labels as written. */
  labels: PieceMetadata
  /** The labels, parsed: owner, group key id, group, salt. */
  view: PieceMetadataView
  /** Bytes of envelope before the ciphertext. */
  headerLength: number
  /** The declared inner CAR length. */
  plaintextLength: number | undefined
}

/**
 * The public header of an encrypted upload, or undefined when `head` doesn't
 * start with one: a FEE scheme 2 header with `content_type`
 * `application/vnd.ipld.car` and format 2 Keysmith labels. Anything else is
 * plain content and needs no key. Read up to `ENVELOPE_PROBE_BYTES`
 * first. The header is unauthenticated until the first chunk tag verifies.
 *
 * @param head - The first bytes of a file.
 * @throws {DecryptError} `format-1` for an upload filecoin-pin 2.3 or 2.4 wrote, which is encrypted but no longer readable.
 */
export async function readEnvelopeHeader(
  head: Uint8Array
): Promise<EnvelopeHeader | undefined> {
  let info: fee.EnvelopeInfo
  try {
    info = await fee.parse(head)
  } catch {
    return undefined
  }
  if (
    info.scheme !== 'chunked' ||
    info.contentType !== CAR_CONTENT_TYPE ||
    info.appMetadata == null
  )
    return undefined
  let view: PieceMetadataView
  try {
    view = readPieceMetadata(info.appMetadata as Record<string, unknown>)
  } catch (error) {
    const format1 = format1Message(error)
    if (format1 != null) throw new DecryptError('format-1', format1)
    return undefined
  }
  return {
    labels: info.appMetadata as unknown as PieceMetadata,
    view,
    headerLength: info.params.headerLength,
    plaintextLength: info.params.plaintextLength,
  }
}

/**
 * Whether `head` starts a FEE envelope around a CAR (`content_type`
 * `application/vnd.ipld.car`), as filecoin-pin's `get` decides that a
 * download is encrypted. It reads neither the scheme nor the labels: a
 * one-shot envelope, a format 1 upload, or one with no Keysmith labels
 * counts too, and decrypting it then fails with a {@link DecryptError} that
 * says why, such as `not-encrypted` or `format-1`. {@link readEnvelopeHeader}
 * checks the scheme and the labels.
 *
 * @param head - The first bytes of a file.
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/ipfs-get.ts
 */
export async function isEnvelope(head: Uint8Array): Promise<boolean> {
  try {
    return (await fee.parse(head)).contentType === CAR_CONTENT_TYPE
  } catch {
    return false
  }
}
