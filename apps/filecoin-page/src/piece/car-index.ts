/**
 * An index of the blocks of a CAR, built while its bytes pass by. It reads
 * each section's length and CID and skips over the block, so a piece of any
 * size is indexed without being held in memory.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import { decode } from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { MAX_SECTION_BYTES } from '../ipfs/car.ts'
import { blockKey } from '../ipfs/network.ts'

/** The largest CAR header the indexer accepts. */
const MAX_HEADER_BYTES = 64 * 1024
/** Bytes of a section that are enough to read its length and its CID. */
const SECTION_HEAD_BYTES = 160

/** Where a block's bytes are in the CAR: the offset of the first byte, and how many. */
export type BlockPlace = readonly [offset: number, length: number]

/** Read an unsigned varint at the start of `bytes`. `undefined` when more bytes are needed, `null` when it is too long. */
function readVarint(
  bytes: Uint8Array
): [value: number, length: number] | undefined | null {
  let value = 0
  for (let index = 0; index < 8; index++) {
    const byte = bytes[index]
    if (byte == null) return undefined
    value += (byte & 0x7f) * 2 ** (7 * index)
    if ((byte & 0x80) === 0) return [value, index + 1]
  }
  return null
}

/** Indexes the blocks of a CARv1 stream. */
export class CarIndexer {
  /** The roots of the header, once it has been read. */
  roots: CID[] | undefined
  /** Whether the bytes turned out not to be a CARv1. Nothing is read after that. */
  failed = false
  /** Where each block is, by {@link blockKey}. The first copy of a block counts. */
  readonly index = new Map<string, BlockPlace>()
  /** The offset in the CAR of the next byte to read. */
  #offset = 0
  /** Bytes of the block under way that are still to come. */
  #skip = 0
  /** Bytes that arrived but do not yet hold a whole header or section head. */
  #pending: Uint8Array | undefined

  /**
   * Read the next bytes of the stream.
   *
   * @param chunk - The bytes, in order.
   */
  push(chunk: Uint8Array): void {
    if (this.failed) return
    let bytes = chunk
    if (this.#skip > 0) {
      const skipped = Math.min(this.#skip, bytes.length)
      this.#skip -= skipped
      this.#offset += skipped
      if (skipped === bytes.length) return
      bytes = bytes.subarray(skipped)
    }
    if (this.#pending != null) {
      const joined = new Uint8Array(this.#pending.length + bytes.length)
      joined.set(this.#pending)
      joined.set(bytes, this.#pending.length)
      bytes = joined
      this.#pending = undefined
    }
    let at = 0
    while (at < bytes.length) {
      const rest = bytes.subarray(at)
      const used = this.roots == null ? this.#header(rest) : this.#section(rest)
      if (this.failed) return
      if (used === 0) {
        // Not enough bytes yet. A copy is kept, because the chunk belongs to the caller.
        this.#pending = rest.slice()
        return
      }
      this.#offset += used
      at += used
      if (this.#skip > 0) {
        const skipped = Math.min(this.#skip, bytes.length - at)
        this.#skip -= skipped
        this.#offset += skipped
        at += skipped
      }
    }
  }

  /** Whether the stream ended at the end of a section, as a whole CAR does. */
  get complete(): boolean {
    return (
      !this.failed &&
      this.roots != null &&
      this.#skip === 0 &&
      this.#pending == null
    )
  }

  /** Read the header. Returns the bytes used, or 0 when more are needed. */
  #header(bytes: Uint8Array): number {
    const length = readVarint(bytes)
    if (length === undefined) return 0
    if (length === null || length[0] === 0 || length[0] > MAX_HEADER_BYTES) {
      this.failed = true
      return 0
    }
    const [size, prefix] = length
    if (bytes.length < prefix + size) return 0
    try {
      const header = decode(bytes.subarray(prefix, prefix + size)) as {
        version?: unknown
        roots?: unknown
      }
      const roots = Array.isArray(header.roots)
        ? header.roots.map((root) => CID.asCID(root))
        : undefined
      if (header.version !== 1 || roots == null || roots.includes(null))
        throw new Error('not a CARv1 header')
      this.roots = roots as CID[]
    } catch {
      this.failed = true
      return 0
    }
    return prefix + size
  }

  /** Read one section's length and CID, and note where its block is. Returns the bytes used, or 0 when more are needed. */
  #section(bytes: Uint8Array): number {
    const length = readVarint(bytes)
    if (length === undefined) return 0
    if (length === null || length[0] === 0 || length[0] > MAX_SECTION_BYTES) {
      this.failed = true
      return 0
    }
    const [size, prefix] = length
    const head = Math.min(size, SECTION_HEAD_BYTES)
    if (bytes.length < prefix + head) return 0
    let cid: CID
    let cidSize: number
    try {
      const section = bytes.subarray(prefix, prefix + head)
      cidSize = CID.inspectBytes(section).size
      if (cidSize > head) throw new Error('the CID is cut short')
      cid = CID.decode(section.subarray(0, cidSize))
    } catch {
      this.failed = true
      return 0
    }
    const key = blockKey(cid)
    if (!this.index.has(key))
      this.index.set(key, [this.#offset + prefix + cidSize, size - cidSize])
    this.#skip = size - cidSize
    return prefix + cidSize
  }
}
