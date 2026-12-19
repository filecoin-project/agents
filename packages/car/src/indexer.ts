/**
 * Incremental push-based CARv1 block indexer.
 *
 * Parses each section's length varint and CID as chunks arrive, then skips
 * the rest of the payload.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import {
  type Cid,
  decodeCid,
  decodeCidPrefix,
  SHA256_CODE,
} from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'
import {
  assertHeaderLength,
  DEFAULT_MAX_HEADER_BYTES,
  decodeCarHeaderBody,
} from './header.ts'
import {
  assertSectionLength,
  DEFAULT_MAX_SECTION_BYTES,
  readCarVarint,
} from './section.ts'

/** Default number of bytes to inspect after the section length varint. */
const DEFAULT_SECTION_HEAD_BYTES = 160

/** Byte location of one block inside a CARv1 stream. */
export interface CarIndexEntry {
  /** Block CID. */
  readonly cid: Cid
  /** Byte offset in the CAR where the block's raw payload starts. */
  readonly offset: number
  /** Byte length of the block's raw payload. */
  readonly length: number
}

/** Options for {@link CarIndexer}. */
export interface CarIndexerOptions {
  /** Maximum CARv1 header CBOR body bytes. Defaults to 64 KiB. */
  maxHeaderBytes?: number | undefined
  /** Maximum CARv1 section bytes (CID + block). Defaults to 8 MiB. */
  maxSectionBytes?: number | undefined
  /**
   * Maximum bytes after the section length varint available to decode the CID.
   * The varint counts separately. Defaults to 160. A CID that exceeds the
   * limit fails with `invalid-cid`.
   */
  maxSectionHeadBytes?: number | undefined
}

/**
 * Push-based CARv1 indexer that records each block's byte offset and length.
 * A partial section head can include the first bytes of the payload.
 */
export class CarIndexer {
  /** Root CIDs from the CARv1 header, once the header has arrived. */
  roots: readonly Cid[] | undefined
  /** Whether the stream failed CARv1 validation. Further pushes are ignored. */
  failed = false
  /** The validation error that set {@link failed}, if any. */
  error: CarError | undefined

  readonly #maxHeaderBytes: number
  readonly #maxSectionBytes: number
  readonly #maxSectionHeadBytes: number
  #offset = 0
  #skip = 0
  #pending: Uint8Array | undefined

  constructor(options: CarIndexerOptions = {}) {
    this.#maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES
    this.#maxSectionBytes = options.maxSectionBytes ?? DEFAULT_MAX_SECTION_BYTES
    this.#maxSectionHeadBytes =
      options.maxSectionHeadBytes ?? DEFAULT_SECTION_HEAD_BYTES
  }

  /** Whether the stream is valid and ended cleanly on a section boundary. */
  get complete(): boolean {
    return (
      !this.failed &&
      this.roots !== undefined &&
      this.#skip === 0 &&
      this.#pending === undefined
    )
  }

  /**
   * Feed the next chunk of CAR bytes into the indexer. After the length varint,
   * the indexer waits for `min(sectionLength, maxSectionHeadBytes)` bytes
   * before it decodes the CID and calls this push's `onBlock`. Those bytes
   * can include some or all of the payload.
   *
   * @param chunk - Next sequential bytes of the CAR stream.
   * @param onBlock - Optional callback invoked with each indexed block's CID and byte span.
   */
  push(chunk: Uint8Array, onBlock?: (entry: CarIndexEntry) => void): void {
    if (this.failed || chunk.length === 0) return

    let bytes = chunk
    if (this.#skip > 0) {
      const skipped = Math.min(this.#skip, bytes.length)
      this.#skip -= skipped
      this.#offset += skipped
      if (skipped === bytes.length) return
      bytes = bytes.subarray(skipped)
    }

    if (this.#pending !== undefined) {
      const joined = new Uint8Array(this.#pending.length + bytes.length)
      joined.set(this.#pending, 0)
      joined.set(bytes, this.#pending.length)
      bytes = joined
      this.#pending = undefined
    }

    let at = 0
    while (at < bytes.length) {
      const rest = at === 0 ? bytes : bytes.subarray(at)
      const used =
        this.roots === undefined
          ? this.#readHeader(rest)
          : this.#readSection(rest, onBlock)
      if (this.failed) return
      if (used === 0) {
        // Retain an owned copy because the caller may reuse `chunk`.
        this.#pending = new Uint8Array(rest)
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

  #fail(error: CarError): 0 {
    this.failed = true
    this.error = error
    this.#pending = undefined
    return 0
  }

  #readHeader(bytes: Uint8Array): number {
    try {
      const varint = readCarVarint(bytes, 0)
      if (varint === undefined) return 0
      const [bodyLen, prefixLen] = varint
      assertHeaderLength(bodyLen, this.#maxHeaderBytes)
      const total = prefixLen + bodyLen
      if (bytes.length < total) return 0
      this.roots = decodeCarHeaderBody(bytes.subarray(prefixLen, total)).roots
      return total
    } catch (error) {
      if (error instanceof CarError) return this.#fail(error)
      throw error
    }
  }

  #readSection(
    bytes: Uint8Array,
    onBlock?: (entry: CarIndexEntry) => void
  ): number {
    let sectionLen: number
    let prefixLen: number
    try {
      const varint = readCarVarint(bytes, 0)
      if (varint === undefined) return 0
      ;[sectionLen, prefixLen] = varint
      assertSectionLength(sectionLen, this.#maxSectionBytes)
    } catch (error) {
      if (error instanceof CarError) return this.#fail(error)
      throw error
    }

    const headLen = Math.min(sectionLen, this.#maxSectionHeadBytes)
    if (bytes.length < prefixLen + headLen) return 0

    let cid: Cid
    let cidEnd: number
    try {
      const head = bytes.subarray(prefixLen, prefixLen + headLen)
      if (
        head.length >= 36 &&
        head[0] === 0x01 &&
        (head[1] as number) < 0x80 &&
        head[2] === SHA256_CODE &&
        head[3] === 0x20
      ) {
        cidEnd = 36
        cid = decodeCid(new Uint8Array(head.subarray(0, 36)))
      } else {
        cidEnd = decodeCidPrefix(head, 0).nextOffset
        // Copy CID bytes so `entry.cid` does not pin the caller's stream chunk.
        cid = decodeCid(new Uint8Array(head.subarray(0, cidEnd)))
      }
    } catch (error) {
      return this.#fail(
        new CarError('invalid-cid', 'Invalid CID in CAR section', {
          cause: error,
        })
      )
    }

    const blockLen = sectionLen - cidEnd
    const blockOffset = this.#offset + prefixLen + cidEnd
    this.#skip = blockLen
    onBlock?.({ cid, offset: blockOffset, length: blockLen })
    return prefixLen + cidEnd
  }
}
