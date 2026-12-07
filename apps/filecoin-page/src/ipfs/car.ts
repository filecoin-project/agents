/**
 * A streaming CARv1 reader backed by `@filecoin-project/car`. It yields each
 * block as soon as its bytes arrive, so a file streams to the browser while
 * the CAR is still on the wire.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import { CarError } from '@filecoin-project/car/errors'
import { DEFAULT_MAX_HEADER_BYTES } from '@filecoin-project/car/header'
import { readCar as readCarBlocks } from '@filecoin-project/car/reader'
import type { Block } from '@filecoin-project/unixfs/cid'
import { RetrievalError } from './errors.ts'

/** The largest section the reader accepts: a 2 MiB block, the most a peer exchanges, and its CID. */
export const MAX_SECTION_BYTES = 2 * 1024 * 1024 + 128

/**
 * Read the blocks of a CARv1 stream in order. The reader does not check a
 * block against its CID: the caller does. Returning early cancels the
 * download.
 *
 * @param stream - The CAR bytes.
 * @throws {RetrievalError} `unavailable` for a CAR that is cut short or malformed.
 */
export async function* readCar(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<Block, void, undefined> {
  try {
    yield* readCarBlocks(stream, {
      maxHeaderBytes: DEFAULT_MAX_HEADER_BYTES,
      maxSectionBytes: MAX_SECTION_BYTES,
    })
  } catch (error) {
    if (error instanceof CarError) {
      throw new RetrievalError(
        'unavailable',
        `The provider sent a malformed CAR: ${error.message}`
      )
    }
    throw error
  }
}
