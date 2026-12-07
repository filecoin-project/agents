/**
 * Streaming decryption of a FEE scheme 2 envelope (`decrypt`,
 * `readAuthenticatedHeader`, and `decryptToSink`). Kept apart from encryption
 * so readers don't pull CAR packing or write-side key derivation.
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
import {
  checkUnpackOptions,
  type UnpackOptions,
  type UnpackResult,
  type UnpackSink,
  unpackInnerCar,
} from '../car/unpack.ts'
import { type ByteSource, guarded, toStream } from '../internal/bytes.ts'
import { CAR_CONTENT_TYPE, NOT_ENCRYPTED } from '../internal/constants.ts'
import { toDecryptError } from '../internal/decrypt-error.ts'
import { DecryptError } from '../internal/error-classes.ts'
import { format1Message } from '../internal/format1.ts'
import type { EnvelopeHeader } from './header.ts'

/**
 * Tell FEE's 64 GiB limit apart from a cut download: FEE throws its base
 * length error for both. FEE checks a declared length against the limit
 * before it calls the resolver, and checks a final chunk too short for its tag
 * only after, so the base error with no resolver call is the limit. Past the
 * header, only a count of the bytes tells them apart. Call `resolving` when
 * FEE calls the resolver, and pipe the envelope through `stream`, which only
 * counts.
 */
function lengthWatch(): {
  stream: TransformStream<Uint8Array, Uint8Array>
  resolving: () => void
  pastLimit: (error: unknown) => boolean
} {
  let resolved = false
  let received = 0
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.length
      controller.enqueue(chunk)
    },
  })
  const pastLimit = (error: unknown): boolean =>
    error instanceof fee.errors.InvalidCiphertextLengthError &&
    !(error instanceof fee.errors.TruncatedCiphertextError) &&
    !(error instanceof fee.errors.ExcessCiphertextError) &&
    (!resolved || received > fee.constants.MAX_ENCODED_OBJECT_SIZE)
  return {
    stream,
    resolving: () => {
      resolved = true
    },
    pastLimit,
  }
}

/** Options for {@link decrypt}. */
export interface DecryptOptions {
  /** Cancels the decryption, and the key resolver through FEE's signal. */
  signal?: AbortSignal | undefined
}

/**
 * Decrypt an envelope. The resolver gets the envelope's unauthenticated
 * header and must check its labels before it derives a key; this package's
 * resolvers do. Each 256 KiB chunk is released only after its tag verifies,
 * and the end is confirmed only at the final chunk, so discard everything
 * read when the stream fails. The resolved key is zeroed once the stream
 * ends, fails, or is cancelled, and a key that arrives after that is zeroed
 * as it arrives: FEE leaves a resolver's key to the caller, even one it
 * discards after a cancel. Stream errors are {@link DecryptError}s.
 *
 * @param envelope - The envelope's bytes: `encrypted.fee`, from the outer CAR.
 * @param resolveKey - Returns the piece key for the envelope's labels. It gets FEE's signal, which aborts when the stream is cancelled or fails.
 * @param options - `signal` cancels the decryption: the stream errors with the signal's reason, as a {@link DecryptError}.
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope#resolve-a-key-from-envelope-metadata
 */
export function decrypt(
  envelope: ByteSource,
  resolveKey: fee.KeyResolver,
  options: DecryptOptions = {}
): ReadableStream<Uint8Array> {
  let resolved: Uint8Array | undefined
  let ended = false
  const lengths = lengthWatch()
  const resolver: fee.KeyResolver = async (info, signal) => {
    lengths.resolving()
    // FEE refuses any scheme but chunked before it calls a resolver.
    if (info.contentType !== CAR_CONTENT_TYPE)
      throw new DecryptError('not-encrypted', NOT_ENCRYPTED)
    const key = await resolveKey(info, signal)
    // The stream ended while the resolver ran: FEE discards this key, and nothing will zero it later.
    if (ended || signal.aborted) {
      key.fill(0)
      throw new DecryptError('decrypt-failed', 'The decryption was cancelled')
    }
    resolved = key
    return key
  }
  const pair = fee.decrypt(
    resolver,
    options.signal == null ? undefined : { signal: options.signal }
  )
  let ciphertext: ReadableStream<Uint8Array>
  try {
    ciphertext = toStream(envelope)
      .pipeThrough(lengths.stream)
      .pipeThrough(pair)
  } catch (error) {
    // A locked envelope stream throws here, before any key exists.
    throw toDecryptError(error)
  }
  return guarded(
    ciphertext,
    () => {
      ended = true
      resolved?.fill(0)
    },
    (error) =>
      lengths.pastLimit(error)
        ? new DecryptError(
            'wrong-key-or-modified',
            'The encrypted upload is larger than the 64 GiB an upload can be'
          )
        : toDecryptError(error)
  )
}

/**
 * Read and authenticate the envelope header and first chunk of `envelope`,
 * returning the authenticated {@link EnvelopeHeader} and cancelling the stream
 * immediately so only the leading bytes are consumed.
 *
 * FEE releases chunk 0 only after its GCM tag verifies, and that tag covers
 * the protected header (including `appMetadata` / Keysmith labels) in AAD.
 * Cancelling the stream zeroes the derived piece key. Authenticating chunk 0
 * proves that a holder of the upload's key wrote those labels and chunk 0, not
 * that an untrusted third-party CID holds an upload you meant to share.
 *
 * @param envelope - The envelope's bytes or stream.
 * @param resolveKey - Returns the piece key for the envelope's labels.
 * @param options - Optional `signal` to cancel the read.
 * @throws {DecryptError} On wrong key, tampered header or chunk 0, format 1, or non-envelope input.
 */
export async function readAuthenticatedHeader(
  envelope: ByteSource,
  resolveKey: fee.KeyResolver,
  options: DecryptOptions = {}
): Promise<EnvelopeHeader> {
  let header: EnvelopeHeader | undefined
  const capturingResolver: fee.KeyResolver = async (info, signal) => {
    const key = await resolveKey(info, signal)
    if (info.scheme === 'chunked' && info.appMetadata != null) {
      let view: PieceMetadataView
      try {
        view = readPieceMetadata(info.appMetadata as Record<string, unknown>)
      } catch (error) {
        key.fill(0)
        const format1 = format1Message(error)
        if (format1 != null) throw new DecryptError('format-1', format1)
        throw new DecryptError('not-encrypted', NOT_ENCRYPTED)
      }
      header = {
        labels: info.appMetadata as unknown as PieceMetadata,
        view,
        headerLength: info.params.headerLength,
        plaintextLength: info.params.plaintextLength,
      }
    }
    return key
  }
  let source: ReadableStreamDefaultReader<Uint8Array>
  try {
    source = toStream(envelope).getReader()
  } catch (error) {
    throw toDecryptError(error)
  }
  const feed = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = await source.read()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
      cancel() {
        // Cancelled explicitly below so upstream is stopped before returning.
      },
    },
    { highWaterMark: 0 }
  )
  const plaintext = decrypt(feed, capturingResolver, options)
  const reader = plaintext.getReader()
  try {
    // FEE only enqueues chunk 0 (or closes on 0-byte plaintext) after its GCM
    // tag verifies, which authenticates the protected header in AAD.
    await reader.read()
    await reader.cancel()
    await source.cancel().catch(() => undefined)
    if (!header) {
      throw new DecryptError('not-encrypted', NOT_ENCRYPTED)
    }
    return header
  } catch (error) {
    await reader.cancel(error).catch(() => undefined)
    await source.cancel(error).catch(() => undefined)
    throw toDecryptError(error)
  } finally {
    reader.releaseLock()
    source.releaseLock()
  }
}

/** Options for {@link decryptToSink}: the inner CAR's name rules and limits, and a signal. */
export interface DecryptToSinkOptions extends UnpackOptions, DecryptOptions {}

/**
 * Decrypt an envelope and unpack its inner CAR into `sink` in one pass. It
 * resolves only once FEE has verified the final chunk and the inner CAR has
 * delivered every block its nodes name: publish the sink's output then, and
 * remove it on any error.
 *
 * @param envelope - The envelope's bytes.
 * @param resolveKey - Returns the piece key for the envelope's labels.
 * @param sink - Creates the tree and writes the bytes.
 * @param options - The name rules and limits. Set `windows` when the sink writes to a Windows file system. `signal` cancels the decryption and the sink's next call, and a cancel that lands after the last write still fails the call.
 * @throws {DecryptError} With a message that names nothing from inside the envelope. A sink or source error becomes `decrypt-failed` with its code (`ENOSPC`, say) in the message and the original error as `cause`, which may name the caller's own paths. On any failure the envelope source is cancelled and the piece key zeroed.
 * @throws {RangeError} When a limit option is not a whole number of at least 0, before the envelope is read or a key is asked for.
 */
export async function decryptToSink(
  envelope: ByteSource,
  resolveKey: fee.KeyResolver,
  sink: UnpackSink,
  options: DecryptToSinkOptions = {}
): Promise<UnpackResult> {
  // A bad limit is the caller's mistake: a RangeError before any key is asked for, as openArchive throws.
  checkUnpackOptions(options)
  const { signal } = options
  // FEE stops watching the signal once it has decrypted the last chunk, which for a small upload is before the sink sees anything.
  const watched: UnpackSink =
    signal == null
      ? sink
      : {
          begin: (tree) => {
            signal.throwIfAborted()
            return sink.begin(tree)
          },
          write: (path, offset, bytes) => {
            signal.throwIfAborted()
            return sink.write(path, offset, bytes)
          },
        }
  let plaintext: ReadableStream<Uint8Array> | undefined
  try {
    plaintext = decrypt(envelope, resolveKey, { signal })
    const result = await unpackInnerCar(plaintext, watched, options)
    signal?.throwIfAborted()
    return result
  } catch (error) {
    await plaintext?.cancel(error).catch(() => undefined)
    throw toDecryptError(error)
  }
}
