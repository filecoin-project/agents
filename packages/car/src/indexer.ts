/**
 * Incremental push-based CARv1 block indexer.
 *
 * Scans each section's length varint and CID as chunks arrive and skips over
 * block payload bytes in O(1) without buffering or copying payloads.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import { type Cid, decodeCidPrefix } from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'
import { DEFAULT_MAX_HEADER_BYTES, decodeCarHeaderBody } from './header.ts'
import { DEFAULT_MAX_SECTION_BYTES, readCarVarint } from './section.ts'

/** Default bytes buffered at the start of a section to parse its length varint + CID. */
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
  /** Maximum bytes of a section head (varint + CID) buffered before failing. Defaults to 160. */
  maxSectionHeadBytes?: number | undefined
}

/**
 * Push-based CARv1 indexer that records every block's byte offset and length
 * without keeping block bytes in memory.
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
   * Feed the next chunk of CAR bytes into the indexer, invoking `onBlock` for
   * each complete block header encountered in `chunk`.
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
    let varint: [number, number] | undefined
    try {
      varint = readCarVarint(bytes, 0)
    } catch (error) {
      return this.#fail(
        error instanceof CarError
          ? error
          : new CarError('invalid-varint', 'Malformed CAR header length')
      )
    }
    if (varint === undefined) return 0
    const [bodyLen, prefixLen] = varint
    if (bodyLen === 0) {
      return this.#fail(
        new CarError('invalid-header', 'CAR header length cannot be 0')
      )
    }
    if (bodyLen > this.#maxHeaderBytes) {
      return this.#fail(
        new CarError(
          'header-too-large',
          `CAR header of length ${bodyLen} exceeds maxAllowedHeaderSize of ${this.#maxHeaderBytes}`
        )
      )
    }
    const total = prefixLen + bodyLen
    if (bytes.length < total) return 0
    try {
      const header = decodeCarHeaderBody(bytes.subarray(prefixLen, total))
      this.roots = header.roots
    } catch (error) {
      return this.#fail(
        error instanceof CarError
          ? error
          : new CarError('invalid-header', 'Malformed CAR header', {
              cause: error,
            })
      )
    }
    return total
  }

  #readSection(
    bytes: Uint8Array,
    onBlock?: (entry: CarIndexEntry) => void
  ): number {
    let varint: [number, number] | undefined
    try {
      varint = readCarVarint(bytes, 0)
    } catch (error) {
      return this.#fail(
        error instanceof CarError
          ? error
          : new CarError('invalid-varint', 'Malformed CAR section length')
      )
    }
    if (varint === undefined) return 0
    const [sectionLen, prefixLen] = varint
    if (sectionLen === 0) {
      return this.#fail(
        new CarError('invalid-section', 'CAR section length cannot be 0')
      )
    }
    if (sectionLen > this.#maxSectionBytes) {
      return this.#fail(
        new CarError(
          'section-too-large',
          `CAR section of length ${sectionLen} exceeds maxAllowedSectionSize of ${this.#maxSectionBytes}`
        )
      )
    }
    const headLen = Math.min(sectionLen, this.#maxSectionHeadBytes)
    if (bytes.length < prefixLen + headLen) return 0

    let cid: Cid
    let cidEnd: number
    try {
      const head = bytes.subarray(prefixLen, prefixLen + headLen)
      const decoded = decodeCidPrefix(head, 0)
      // Copy CID bytes so `entry.cid` does not pin the caller's stream chunk.
      const ownedBytes = new Uint8Array(head.subarray(0, decoded.nextOffset))
      cid = decodeCidPrefix(ownedBytes, 0).cid
      cidEnd = decoded.nextOffset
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
