/**
 * Single-allocation in-memory and streaming CARv1 writers.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import type { CidInput } from '@filecoin-project/unixfs'
import { carHeaderLength, encodeCarHeader } from './header.ts'
import {
  type CarBlockInput,
  carSectionLength,
  encodeCarSectionHeader,
  writeCarSection,
} from './section.ts'

/**
 * Compute the exact encoded byte length of a CARv1 archive containing `roots`
 * and `blocks`, without allocating any buffers.
 *
 * @param roots - Root CIDs for the CARv1 header.
 * @param blocks - Blocks (or `{ cid, bytes: { length } }` descriptors) to include.
 */
export function carByteLength(
  roots: readonly CidInput[],
  blocks: readonly {
    readonly cid: CidInput
    readonly bytes: { readonly length: number }
  }[]
): number {
  let total = carHeaderLength(roots)
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as {
      readonly cid: CidInput
      readonly bytes: { readonly length: number }
    }
    total += carSectionLength(block.cid, block.bytes.length)
  }
  return total
}

/**
 * Encode `roots` and `blocks` into a single exact-sized CARv1 `Uint8Array`.
 *
 * @param roots - Root CIDs for the CARv1 header.
 * @param blocks - Ordered list of blocks to write.
 */
export function encodeCar(
  roots: readonly CidInput[],
  blocks: readonly CarBlockInput[]
): Uint8Array {
  const header = encodeCarHeader(roots)
  let total = header.length
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as CarBlockInput
    total += carSectionLength(block.cid, block.bytes.length)
  }
  const out = new Uint8Array(total)
  out.set(header, 0)
  let pos = header.length
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as CarBlockInput
    pos = writeCarSection(block.cid, block.bytes, out, pos)
  }
  return out
}

/**
 * Stream a CARv1 archive for `roots` and `blocks`, yielding the header and
 * each block's section prefix and payload without copying block payloads.
 *
 * @param roots - Root CIDs for the CARv1 header.
 * @param blocks - Sync or async iterable of blocks to write.
 */
export async function* writeCar(
  roots: readonly CidInput[],
  blocks: Iterable<CarBlockInput> | AsyncIterable<CarBlockInput>
): AsyncGenerator<Uint8Array, void, undefined> {
  yield encodeCarHeader(roots)
  for await (const block of blocks) {
    yield encodeCarSectionHeader(block.cid, block.bytes.length)
    if (block.bytes.length > 0) {
      yield block.bytes
    }
  }
}
