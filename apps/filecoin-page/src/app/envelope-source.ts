/**
 * Random-access reader for an encrypted envelope that pre-fetches its first
 * {@link HEAD_BYTES} once so opening an archive costs one range request.
 *
 * @module
 */

import type { openArchive } from '@filecoin-project/encryption/archive'

/** Bytes of the envelope read up front: its header and, for a small upload, all of its metadata. */
const HEAD_BYTES = 256 * 1024

/** A read from the envelope with range requests, as `openArchive` takes it. */
export type EnvelopeSource = Exclude<
  Parameters<typeof openArchive>[0],
  Uint8Array
>

/**
 * Build an {@link EnvelopeSource} backed by `readRange`, caching the first
 * {@link HEAD_BYTES} so header inspection and small-archive opens share one read.
 *
 * @param size - Total envelope size in bytes.
 * @param readRange - Fetches `[offset, offset + length)` as a byte stream.
 */
export async function cachedEnvelopeSource(
  size: number,
  readRange: (
    offset: number,
    length: number,
    signal?: AbortSignal
  ) => Promise<ReadableStream<Uint8Array>>
): Promise<{ source: EnvelopeSource; head: Uint8Array }> {
  const head = new Uint8Array(
    await new Response(
      await readRange(0, Math.min(size, HEAD_BYTES))
    ).arrayBuffer()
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
        return readRange(offset, length, signal)
      },
    },
  }
}
