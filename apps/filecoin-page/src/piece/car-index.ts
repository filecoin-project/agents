/**
 * An index of the blocks of a CAR, built while its bytes pass by. Delegates
 * CARv1 header and section scanning to `@filecoin-project/car`'s incremental
 * {@link BaseCarIndexer}, so a piece of any size is indexed without holding
 * block bytes in memory.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import { CarIndexer as BaseCarIndexer } from '@filecoin-project/car/indexer'
import { CID } from 'multiformats/cid'
import { MAX_SECTION_BYTES } from '../ipfs/car.ts'
import { blockKey } from '../ipfs/network.ts'

/** The largest CAR header the indexer accepts. */
const MAX_HEADER_BYTES = 64 * 1024
/** Bytes of a section that are enough to read its length and its CID. */
const SECTION_HEAD_BYTES = 160

/** Where a block's bytes are in the CAR: the offset of the first byte, and how many. */
export type BlockPlace = readonly [offset: number, length: number]

/** Indexes the blocks of a CARv1 stream. */
export class CarIndexer {
  /** The roots of the header, once it has been read. */
  roots: CID[] | undefined
  /** Where each block is, by {@link blockKey}. The first copy of a block counts. */
  readonly index = new Map<string, BlockPlace>()

  readonly #inner = new BaseCarIndexer({
    maxHeaderBytes: MAX_HEADER_BYTES,
    maxSectionBytes: MAX_SECTION_BYTES,
    maxSectionHeadBytes: SECTION_HEAD_BYTES,
  })

  /** Whether the bytes turned out not to be a CARv1. Nothing is read after that. */
  get failed(): boolean {
    return this.#inner.failed
  }

  /** Whether the stream ended at the end of a section, as a whole CAR does. */
  get complete(): boolean {
    return this.#inner.complete
  }

  /**
   * Read the next bytes of the stream.
   *
   * @param chunk - The bytes, in order.
   */
  push(chunk: Uint8Array): void {
    this.#inner.push(chunk, ({ cid, offset, length }) => {
      const key = blockKey(cid)
      if (!this.index.has(key)) this.index.set(key, [offset, length])
    })
    if (this.roots == null && this.#inner.roots !== undefined) {
      this.roots = this.#inner.roots.map((root) => CID.decode(root.bytes))
    }
  }
}
