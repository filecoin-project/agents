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
} from '@filecoin-project/unixfs'
import { CarError } from './errors.ts'
import {
  assertHeaderLength,
  type CarHeader,
  DEFAULT_MAX_HEADER_BYTES,
  decodeCarHeader,
  decodeCarHeaderBody,
} from './header.ts'
import {
  assertSectionLength,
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
   * Return the next block, or `undefined` at clean EOF or after {@link close}.
   *
   * Must be called sequentially; overlapping calls reject without advancing the
   * cursor.
   */
  next(): Promise<CarBlock | undefined>
  /** Async iterator yielding every remaining block and closing the source on exit. */
  blocks(): AsyncGenerator<CarBlock, void, undefined>
  /**
   * Stop pending and future reads, discard buffered bytes, and release the source.
   * Repeated calls are safe. If a read is pending, close releases the stream
   * lock without waiting for cancellation or iterator cleanup to finish.
   */
  close(): Promise<void>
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
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  #iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array> | undefined
  #interrupt: (() => void) | undefined
  #buf: Uint8Array = EMPTY
  #pos = 0
  closed = false

  constructor(source: CarByteSource) {
    if (source instanceof Uint8Array) {
      this.#buf = source
      return
    }
    if (typeof source === 'object' && source !== null) {
      if ('getReader' in source && typeof source.getReader === 'function') {
        this.#reader = source.getReader()
        return
      }
      if (Symbol.asyncIterator in source) {
        this.#iterator = source[Symbol.asyncIterator]()
        return
      }
      if (Symbol.iterator in source) {
        this.#iterator = source[Symbol.iterator]()
        return
      }
    }
    throw new TypeError(
      'CAR source must be a Uint8Array, Iterable, AsyncIterable, or ReadableStream'
    )
  }

  /** Let {@link close} end a pull even when an async generator queues return() behind next(). */
  #pull(iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array>) {
    return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
      this.#interrupt = () => resolve({ done: true, value: undefined })
      Promise.resolve(iterator.next()).then(resolve, reject)
    })
  }

  /** Release the stream lock and drop references to a finished source. */
  #release(): void {
    this.#reader?.releaseLock()
    this.#reader = undefined
    this.#iterator = undefined
    this.#interrupt = undefined
  }

  /** Pull the next non-empty chunk into `#buf`. Returns `false` at EOF. */
  async #refill(): Promise<boolean> {
    this.#buf = EMPTY
    this.#pos = 0
    try {
      for (;;) {
        let step:
          | ReadableStreamReadResult<Uint8Array>
          | IteratorResult<Uint8Array>
        if (this.#reader) step = await this.#reader.read()
        else if (this.#iterator) step = await this.#pull(this.#iterator)
        else return false
        this.#interrupt = undefined
        if (this.closed || step.done) break
        if (step.value.length === 0) continue
        this.#buf = step.value
        return true
      }
    } catch (error) {
      this.#release()
      throw error
    }
    this.#release()
    return false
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
    const tmp = new Uint8Array(8)
    for (let i = 0; i < 8; i++) {
      if (this.#pos >= this.#buf.length && !(await this.#refill())) {
        if (i === 0) return undefined
        throw new CarError(
          'truncated',
          'Unexpected end of stream while reading varint'
        )
      }
      const b = this.#buf[this.#pos++] as number
      tmp[i] = b
      if (b < 0x80) break
    }
    const decoded = readCarVarint(tmp, 0)
    return (decoded as [number, number])[0]
  }

  /**
   * Return a zero-copy view of `length` buffered bytes and advance the cursor,
   * or `undefined` if fewer than `length` bytes are currently buffered.
   */
  takeBuffered(length: number): Uint8Array | undefined {
    if (this.#buf.length - this.#pos < length) return undefined
    const view = this.#buf.subarray(this.#pos, this.#pos + length)
    this.#pos += length
    return view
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

  /** Cancel at the source so a stalled read cannot block closure. */
  async close(reading = false): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.#buf = EMPTY
    this.#pos = 0
    this.#interrupt?.()
    try {
      const cleanup = this.#reader
        ? this.#reader.cancel()
        : this.#iterator?.return?.()
      if (reading) {
        // A cancel hook can stall, and generators queue return() behind next().
        Promise.resolve(cleanup).catch(() => undefined)
      } else {
        await cleanup
      }
    } catch {
      // Best-effort close on early exit.
    } finally {
      this.#release()
    }
  }
}

/**
 * Decode a CID and payload slice out of a complete section buffer.
 *
 * Copies CID bytes into an owned `Uint8Array` so retaining `block.cid` never
 * pins the section or payload buffer, and optionally copies the payload bytes
 * when `section` aliases a reusable chunk buffer.
 */
function decodeSection(section: Uint8Array, copyPayload = false): CarBlock {
  let cid: Cid
  let nextOffset: number
  // Fast path: standard 36-byte CIDv1 (1-byte codec + sha2-256) decoded once into an owned copy.
  if (
    section.length >= 36 &&
    section[0] === 0x01 &&
    (section[1] as number) < 0x80 &&
    section[2] === SHA256_CODE &&
    section[3] === 0x20
  ) {
    nextOffset = 36
    cid = decodeCid(new Uint8Array(section.subarray(0, 36)))
  } else {
    try {
      ;({ nextOffset } = decodeCidPrefix(section, 0))
    } catch (error) {
      throw new CarError('invalid-cid', 'Invalid CID in CAR section', {
        cause: error,
      })
    }
    cid = decodeCid(new Uint8Array(section.subarray(0, nextOffset)))
  }
  const payload = section.subarray(nextOffset)
  return {
    cid,
    bytes: copyPayload ? new Uint8Array(payload) : payload,
  }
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
  const cursor = new StreamCursor(source)

  let header: CarHeader
  try {
    const headerLen = await cursor.readVarint()
    if (headerLen === undefined) {
      throw new CarError('truncated', 'CAR stream is empty')
    }
    assertHeaderLength(headerLen, maxHeaderBytes)
    const headerBody = await cursor.readExact(headerLen)
    header = decodeCarHeaderBody(headerBody)
  } catch (error) {
    await cursor.close()
    throw error
  }

  let reading = false
  const next = async (): Promise<CarBlock | undefined> => {
    if (cursor.closed) return undefined
    if (reading) {
      throw new Error('Concurrent CarReader.next() calls are not allowed')
    }
    reading = true
    try {
      const sectionLen = await cursor.readVarint()
      if (cursor.closed || sectionLen === undefined) return undefined
      assertSectionLength(sectionLen, maxSectionBytes)
      const buffered = cursor.takeBuffered(sectionLen)
      if (buffered !== undefined) {
        return decodeSection(buffered, true)
      }
      const section = await cursor.readExact(sectionLen)
      return cursor.closed ? undefined : decodeSection(section)
    } catch (error) {
      // Cancellation can interrupt a partial varint or section.
      if (cursor.closed) return undefined
      throw error
    } finally {
      reading = false
    }
  }

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => (closing ??= cursor.close(reading))

  async function* blocks(): AsyncGenerator<CarBlock, void, undefined> {
    try {
      for (;;) {
        const block = await next()
        if (cursor.closed || block === undefined) return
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
    assertSectionLength(sectionLen, maxSectionBytes)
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
