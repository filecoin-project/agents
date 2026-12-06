/**
 * Fast streaming and in-memory CARv1 reader with strict header and section
 * size enforcement, single-pass chunk cursor (no per-byte awaits), and bounded
 * memory per section even on 1-byte input chunks.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import {
  type Cid,
  decodeCid,
  decodeCidPrefix,
  SHA256_CODE,
  varintLength,
  writeVarint,
} from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'
import {
  type CarHeader,
  DEFAULT_MAX_HEADER_BYTES,
  decodeCarHeader,
  decodeCarHeaderBody,
} from './header.ts'
import {
  type CarBlock,
  DEFAULT_MAX_SECTION_BYTES,
  readCarVarint,
} from './section.ts'

/** Any byte source accepted by {@link openCar} and {@link readCar}. */
export type CarByteSource =
  | Uint8Array
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>

/** Size limits for reading a CARv1 stream or buffer. */
export interface CarReadOptions {
  /** Maximum CARv1 header CBOR body bytes. Defaults to 64 KiB. */
  maxHeaderBytes?: number | undefined
  /** Maximum CARv1 section bytes (CID + block). Defaults to 8 MiB. */
  maxSectionBytes?: number | undefined
}

/** An open streaming CARv1 reader whose header has already been verified. */
export interface CarReader {
  /** Root CIDs declared in the CARv1 header. */
  readonly roots: readonly Cid[]
  /**
   * Read and return the next block, or `undefined` at clean end of stream.
   *
   * Must be called sequentially; overlapping calls reject without advancing the
   * cursor.
   */
  next(): Promise<CarBlock | undefined>
  /** Async iterator yielding every remaining block and closing the source on exit. */
  blocks(): AsyncGenerator<CarBlock, void, undefined>
  /** Release the underlying stream or iterator early. */
  close(): Promise<void>
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  if (
    typeof ReadableStream !== 'undefined' &&
    value instanceof ReadableStream
  ) {
    return true
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object ReadableStream]' &&
    typeof (value as ReadableStream<Uint8Array>).getReader === 'function'
  )
}

interface ChunkPuller {
  pull(): Uint8Array | undefined | Promise<Uint8Array | undefined>
  close(): void | Promise<void>
}

function createChunkPuller(source: CarByteSource): ChunkPuller {
  if (source instanceof Uint8Array) {
    let emitted = false
    return {
      pull() {
        if (emitted) return undefined
        emitted = true
        return source.length > 0 ? source : undefined
      },
      close() {
        // Nothing to release for a Uint8Array.
      },
    }
  }
  if (isReadableStream(source)) {
    const reader = source.getReader()
    let closed = false
    return {
      async pull() {
        for (;;) {
          const step = await reader.read()
          if (step.done) {
            closed = true
            reader.releaseLock()
            return undefined
          }
          if (step.value.length > 0) return step.value
        }
      },
      async close() {
        if (closed) return
        closed = true
        try {
          await reader.cancel()
        } catch {
          // Best-effort cancel on early exit.
        } finally {
          try {
            reader.releaseLock()
          } catch {
            // Lock already released.
          }
        }
      },
    }
  }
  if (Symbol.asyncIterator in source) {
    const iter = source[Symbol.asyncIterator]()
    let closed = false
    return {
      async pull() {
        for (;;) {
          const step = await iter.next()
          if (step.done) {
            closed = true
            return undefined
          }
          if (step.value.length > 0) return step.value
        }
      },
      async close() {
        if (closed) return
        closed = true
        if (typeof iter.return === 'function') {
          try {
            await iter.return()
          } catch {
            // Best-effort close on early exit.
          }
        }
      },
    }
  }
  if (Symbol.iterator in source) {
    const iter = source[Symbol.iterator]()
    let closed = false
    return {
      pull() {
        for (;;) {
          const step = iter.next()
          if (step.done) {
            closed = true
            return undefined
          }
          if (step.value.length > 0) return step.value
        }
      },
      close() {
        if (closed) return
        closed = true
        if (typeof iter.return === 'function') {
          try {
            iter.return()
          } catch {
            // Best-effort close on early exit.
          }
        }
      },
    }
  }
  throw new TypeError(
    'CAR source must be a Uint8Array, Iterable, AsyncIterable, or ReadableStream'
  )
}

const EMPTY = new Uint8Array(0)

/**
 * Single-pass streaming cursor over incoming `Uint8Array` chunks.
 *
 * Reads varints synchronously whenever bytes are already buffered and copies
 * each header or section into a single exact-sized buffer, so even 1-byte
 * chunks never retain chunk arrays in memory.
 */
class StreamCursor {
  readonly #puller: ChunkPuller
  #buf: Uint8Array = EMPTY
  #pos = 0
  #eof = false

  constructor(puller: ChunkPuller) {
    this.#puller = puller
  }

  /** Pull the next non-empty chunk into `#buf`. Returns `false` at EOF. */
  async #refill(): Promise<boolean> {
    if (this.#eof) return false
    const next = await this.#puller.pull()
    if (next === undefined) {
      this.#eof = true
      this.#buf = EMPTY
      this.#pos = 0
      return false
    }
    this.#buf = next
    this.#pos = 0
    return true
  }

  /**
   * Read the next minimal unsigned varint, or `undefined` at clean EOF (0
   * bytes read). Throws `truncated` if the stream ends mid-varint.
   */
  async readVarint(): Promise<number | undefined> {
    if (this.#pos < this.#buf.length) {
      const b0 = this.#buf[this.#pos] as number
      if (b0 < 0x80) {
        this.#pos++
        return b0
      }
      const fast = readCarVarint(this.#buf, this.#pos)
      if (fast !== undefined) {
        this.#pos += fast[1]
        return fast[0]
      }
    }

    // Slow path: varint starts at refill boundary or spans chunks (<= 8 bytes).
    let value = 0
    let mult = 1
    for (let i = 0; i < 8; i++) {
      if (this.#pos >= this.#buf.length) {
        if (!(await this.#refill())) {
          if (i === 0) return undefined
          throw new CarError(
            'truncated',
            'Unexpected end of stream while reading varint'
          )
        }
      }
      const b = this.#buf[this.#pos++] as number
      value += (b & 0x7f) * mult
      if (b < 0x80) {
        if (b === 0 && i > 0) {
          throw new CarError('invalid-varint', 'Non-minimal varint encoding')
        }
        if (!Number.isSafeInteger(value)) {
          throw new CarError(
            'invalid-varint',
            'Varint exceeds safe integer range'
          )
        }
        return value
      }
      mult *= 128
    }
    throw new CarError('invalid-varint', 'Varint exceeds 8 bytes')
  }

  /**
   * Read a minimal unsigned varint consuming at most `remaining` bytes from
   * the current section. Throws `invalid-cid` immediately if the section
   * budget runs out before the varint terminates.
   */
  async readSectionVarint(
    remaining: number
  ): Promise<{ value: number; bytesRead: number }> {
    const limit = Math.min(8, remaining)
    let value = 0
    let mult = 1
    for (let i = 0; i < limit; i++) {
      if (this.#pos >= this.#buf.length) {
        if (!(await this.#refill())) {
          throw new CarError(
            'truncated',
            'Unexpected end of CAR stream inside CID'
          )
        }
      }
      const b = this.#buf[this.#pos++] as number
      value += (b & 0x7f) * mult
      if (b < 0x80) {
        if (b === 0 && i > 0) {
          throw new CarError('invalid-varint', 'Non-minimal varint encoding')
        }
        if (!Number.isSafeInteger(value)) {
          throw new CarError(
            'invalid-varint',
            'Varint exceeds safe integer range'
          )
        }
        return { value, bytesRead: i + 1 }
      }
      mult *= 128
    }
    if (remaining < 8) {
      throw new CarError('invalid-cid', 'CID length exceeds CAR section length')
    }
    throw new CarError('invalid-varint', 'Varint exceeds 8 bytes')
  }

  /**
   * Read one binary CIDv0 or CIDv1 from the stream within `maxBytes`,
   * returning the decoded {@link Cid} (owning only its own bytes) and the
   * number of bytes consumed.
   */
  async readCid(maxBytes: number): Promise<{ cid: Cid; cidLen: number }> {
    const avail = this.#buf.length - this.#pos
    // Fast path: standard 36-byte CIDv1 with 1-byte codec and sha2-256.
    if (
      maxBytes >= 36 &&
      avail >= 36 &&
      this.#buf[this.#pos] === 0x01 &&
      (this.#buf[this.#pos + 1] as number) < 0x80 &&
      this.#buf[this.#pos + 2] === SHA256_CODE &&
      this.#buf[this.#pos + 3] === 0x20
    ) {
      const cidBytes = new Uint8Array(
        this.#buf.subarray(this.#pos, this.#pos + 36)
      )
      this.#pos += 36
      return { cid: decodeCid(cidBytes), cidLen: 36 }
    }
    // Fast path: standard 34-byte CIDv0 (`0x12 0x20 <32 bytes>`).
    if (
      maxBytes >= 34 &&
      avail >= 34 &&
      this.#buf[this.#pos] === SHA256_CODE &&
      this.#buf[this.#pos + 1] === 0x20
    ) {
      const cidBytes = new Uint8Array(
        this.#buf.subarray(this.#pos, this.#pos + 34)
      )
      this.#pos += 34
      return { cid: decodeCid(cidBytes), cidLen: 34 }
    }

    // Slow path: CID spans chunks, is CIDv0 across boundary, or has multi-byte codec/digest.
    let remaining = maxBytes
    const v = await this.readSectionVarint(remaining)
    remaining -= v.bytesRead
    if (v.value === SHA256_CODE) {
      // CIDv0: 0x12 0x20 <32-byte digest>.
      const dl = await this.readSectionVarint(remaining)
      remaining -= dl.bytesRead
      if (dl.value !== 32 || remaining < 32) {
        throw new CarError('invalid-cid', 'Invalid CIDv0 in CAR section')
      }
      const cidBytes = new Uint8Array(34)
      cidBytes[0] = SHA256_CODE
      cidBytes[1] = 32
      cidBytes.set(await this.readExact(32), 2)
      return { cid: decodeCid(cidBytes), cidLen: 34 }
    }
    if (v.value !== 1) {
      throw new CarError(
        'invalid-cid',
        `Unsupported CID version ${v.value} in CAR section`
      )
    }
    const c = await this.readSectionVarint(remaining)
    remaining -= c.bytesRead
    const h = await this.readSectionVarint(remaining)
    remaining -= h.bytesRead
    const d = await this.readSectionVarint(remaining)
    remaining -= d.bytesRead
    if (d.value > remaining) {
      throw new CarError('invalid-cid', 'CID length exceeds CAR section length')
    }
    const prefixLen =
      1 + varintLength(c.value) + varintLength(h.value) + varintLength(d.value)
    const cidLen = prefixLen + d.value
    const cidBytes = new Uint8Array(cidLen)
    let pos = writeVarint(cidBytes, 0, 1)
    pos = writeVarint(cidBytes, pos, c.value)
    pos = writeVarint(cidBytes, pos, h.value)
    pos = writeVarint(cidBytes, pos, d.value)
    if (d.value > 0) {
      cidBytes.set(await this.readExact(d.value), pos)
    }
    try {
      return { cid: decodeCid(cidBytes), cidLen }
    } catch (error) {
      throw new CarError('invalid-cid', 'Invalid CID in CAR section', {
        cause: error,
      })
    }
  }

  /**
   * Read exactly `length` bytes into a freshly owned `Uint8Array(length)`.
   * Throws `truncated` if EOF is reached before `length` bytes arrive.
   */
  async readExact(length: number): Promise<Uint8Array> {
    if (length === 0) return EMPTY
    const avail = this.#buf.length - this.#pos
    if (avail >= length) {
      const out = new Uint8Array(
        this.#buf.subarray(this.#pos, this.#pos + length)
      )
      this.#pos += length
      return out
    }
    const out = new Uint8Array(length)
    let filled = 0
    if (avail > 0) {
      out.set(this.#buf.subarray(this.#pos), 0)
      filled = avail
      this.#pos = this.#buf.length
    }
    while (filled < length) {
      if (!(await this.#refill())) {
        throw new CarError(
          'truncated',
          'Unexpected end of CAR stream inside section'
        )
      }
      const take = Math.min(length - filled, this.#buf.length)
      out.set(this.#buf.subarray(0, take), filled)
      filled += take
      this.#pos = take
    }
    return out
  }

  async close(): Promise<void> {
    this.#buf = EMPTY
    this.#pos = 0
    this.#eof = true
    await this.#puller.close()
  }
}

/** Decode a CID and payload slice out of a complete section buffer. */
function decodeSection(section: Uint8Array): CarBlock {
  let cid: Cid
  let nextOffset: number
  try {
    ;({ cid, nextOffset } = decodeCidPrefix(section, 0))
  } catch (error) {
    throw new CarError('invalid-cid', 'Invalid CID in CAR section', {
      cause: error,
    })
  }
  return { cid, bytes: section.subarray(nextOffset) }
}

/**
 * Open a CARv1 stream, validate its header immediately, and return a
 * {@link CarReader} yielding blocks in stream order.
 *
 * Enforces `maxHeaderBytes` and `maxSectionBytes` before buffering any header
 * or section in full. Closes the underlying source if header decoding fails.
 *
 * @param source - CARv1 byte source (`Uint8Array`, sync/async iterable, or `ReadableStream`).
 * @param options - Optional header and section size limits.
 * @throws {CarError} On oversized, non-v1, truncated, or malformed CAR data.
 */
export async function openCar(
  source: CarByteSource,
  options: CarReadOptions = {}
): Promise<CarReader> {
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES
  const maxSectionBytes = options.maxSectionBytes ?? DEFAULT_MAX_SECTION_BYTES
  const cursor = new StreamCursor(createChunkPuller(source))

  let header: CarHeader
  try {
    const headerLen = await cursor.readVarint()
    if (headerLen === undefined) {
      throw new CarError('truncated', 'CAR stream is empty')
    }
    if (headerLen === 0) {
      throw new CarError('invalid-header', 'CAR header length cannot be 0')
    }
    if (headerLen > maxHeaderBytes) {
      throw new CarError(
        'header-too-large',
        `CAR header of length ${headerLen} exceeds maxAllowedHeaderSize of ${maxHeaderBytes}`
      )
    }
    const headerBody = await cursor.readExact(headerLen)
    header = decodeCarHeaderBody(headerBody)
  } catch (error) {
    await cursor.close()
    throw error
  }

  let reading = false
  const next = async (): Promise<CarBlock | undefined> => {
    if (reading) {
      throw new Error('Concurrent CarReader.next() calls are not allowed')
    }
    reading = true
    try {
      const sectionLen = await cursor.readVarint()
      if (sectionLen === undefined) return undefined
      if (sectionLen === 0) {
        throw new CarError('invalid-section', 'CAR section length cannot be 0')
      }
      if (sectionLen > maxSectionBytes) {
        throw new CarError(
          'section-too-large',
          `CAR section of length ${sectionLen} exceeds maxAllowedSectionSize of ${maxSectionBytes}`
        )
      }
      const { cid, cidLen } = await cursor.readCid(sectionLen)
      const bytes = await cursor.readExact(sectionLen - cidLen)
      return { cid, bytes }
    } finally {
      reading = false
    }
  }

  const close = (): Promise<void> => cursor.close()

  async function* blocks(): AsyncGenerator<CarBlock, void, undefined> {
    try {
      for (;;) {
        const block = await next()
        if (block === undefined) return
        yield block
      }
    } finally {
      await close()
    }
  }

  return {
    roots: header.roots,
    next,
    blocks,
    close,
  }
}

/**
 * Stream the blocks of a CARv1 source in order, closing the source on
 * completion, error, or early break.
 *
 * @param source - CARv1 byte source.
 * @param options - Optional header and section size limits.
 * @throws {CarError} On oversized, non-v1, truncated, or malformed CAR data.
 */
export async function* readCar(
  source: CarByteSource,
  options: CarReadOptions = {}
): AsyncGenerator<CarBlock, void, undefined> {
  const reader = await openCar(source, options)
  yield* reader.blocks()
}

/**
 * Synchronously decode an in-memory CARv1 buffer into its roots and blocks.
 *
 * Block payloads are zero-copy subarrays of `bytes`.
 *
 * @param bytes - Complete CARv1 bytes.
 * @param options - Optional header and section size limits.
 * @throws {CarError} On oversized, non-v1, truncated, or malformed CAR data.
 */
export function decodeCar(
  bytes: Uint8Array,
  options: CarReadOptions = {}
): { roots: readonly Cid[]; blocks: CarBlock[] } {
  const maxSectionBytes = options.maxSectionBytes ?? DEFAULT_MAX_SECTION_BYTES
  const { header, nextOffset } = decodeCarHeader(bytes, options)
  const blocks: CarBlock[] = []
  let pos = nextOffset
  const len = bytes.length
  while (pos < len) {
    const varint = readCarVarint(bytes, pos)
    if (varint === undefined) {
      throw new CarError(
        'truncated',
        'Unexpected end of CAR buffer while reading section length'
      )
    }
    const [sectionLen, prefixLen] = varint
    if (sectionLen === 0) {
      throw new CarError('invalid-section', 'CAR section length cannot be 0')
    }
    if (sectionLen > maxSectionBytes) {
      throw new CarError(
        'section-too-large',
        `CAR section of length ${sectionLen} exceeds maxAllowedSectionSize of ${maxSectionBytes}`
      )
    }
    const sectionStart = pos + prefixLen
    const sectionEnd = sectionStart + sectionLen
    if (sectionEnd > len) {
      throw new CarError(
        'truncated',
        'Unexpected end of CAR buffer inside section'
      )
    }
    blocks.push(decodeSection(bytes.subarray(sectionStart, sectionEnd)))
    pos = sectionEnd
  }
  return { roots: header.roots, blocks }
}
