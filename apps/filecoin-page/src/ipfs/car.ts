/**
 * A streaming CARv1 reader. It yields each block as soon as its bytes
 * arrive, so a file streams to the browser while the CAR is still on the
 * wire.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 * @module
 */

import { decode } from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { RetrievalError } from './errors.ts'

/** A block: a CID and the bytes it names. */
export interface Block {
  cid: CID
  bytes: Uint8Array
}

/** The largest section the reader accepts: a 2 MiB block, the most a peer exchanges, and its CID. */
export const MAX_SECTION_BYTES = 2 * 1024 * 1024 + 128

/** The largest CAR header the reader accepts. */
const MAX_HEADER_BYTES = 64 * 1024

const malformed = (what: string): RetrievalError =>
  new RetrievalError(
    'unavailable',
    `The provider sent a malformed CAR: ${what}`
  )

/**
 * Whether a CAR header says version 1. The header is a DAG-CBOR map of
 * `roots` and `version`.
 *
 * @see https://ipld.io/specs/transport/car/carv1/#header
 */
function isVersion1(header: Uint8Array): boolean {
  try {
    const value: unknown = decode(header)
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as { version?: unknown }).version === 1
    )
  } catch {
    return false
  }
}

/** Bytes of a stream, read by exact length without copying a chunk twice. */
class ByteReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>
  #chunks: Uint8Array[] = []
  #length = 0

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader()
  }

  /** Buffer at least `length` bytes. False when the stream ends first. */
  async #fill(length: number): Promise<boolean> {
    while (this.#length < length) {
      const { done, value } = await this.#reader.read()
      if (done) return false
      if (value.length > 0) {
        this.#chunks.push(value)
        this.#length += value.length
      }
    }
    return true
  }

  /** The next `length` bytes, or `undefined` at a clean end of the stream. */
  async take(length: number): Promise<Uint8Array | undefined> {
    if (!(await this.#fill(length))) {
      if (this.#length === 0) return undefined
      throw malformed('it ended inside a section')
    }
    const first = this.#chunks[0] as Uint8Array
    if (first.length >= length) {
      // The common case: the section sits inside one network chunk.
      const out = first.subarray(0, length)
      if (first.length === length) this.#chunks.shift()
      else this.#chunks[0] = first.subarray(length)
      this.#length -= length
      return out
    }
    const out = new Uint8Array(length)
    let filled = 0
    while (filled < length) {
      const chunk = this.#chunks[0] as Uint8Array
      const part = chunk.subarray(0, length - filled)
      out.set(part, filled)
      filled += part.length
      if (part.length === chunk.length) this.#chunks.shift()
      else this.#chunks[0] = chunk.subarray(part.length)
    }
    this.#length -= length
    return out
  }

  /** The next unsigned varint, or `undefined` at a clean end of the stream. */
  async varint(): Promise<number | undefined> {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = (await this.take(1))?.[0]
      if (byte == null) {
        if (shift === 0) return undefined
        throw malformed('it ended inside a length')
      }
      value += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) return value
    }
    throw malformed('a length is too long')
  }

  /** Stop the download. */
  async cancel(): Promise<void> {
    await this.#reader.cancel().catch(() => undefined)
  }
}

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
  const reader = new ByteReader(stream)
  try {
    const headerLength = await reader.varint()
    if (
      headerLength == null ||
      headerLength === 0 ||
      headerLength > MAX_HEADER_BYTES
    )
      throw malformed('it has no header')
    const header = await reader.take(headerLength)
    if (header == null) throw malformed('it has no header')
    // The roots are not needed: every block is matched against the CID that was asked for.
    if (!isVersion1(header)) throw malformed('it is not version 1')
    for (;;) {
      const length = await reader.varint()
      if (length == null) return
      // CARv1 has no empty section: its length covers at least a CID.
      if (length === 0) throw malformed('a section is empty')
      if (length > MAX_SECTION_BYTES) throw malformed('a block is too large')
      const section = await reader.take(length)
      if (section == null) throw malformed('it ended inside a section')
      let cid: CID
      let bytes: Uint8Array
      try {
        ;[cid, bytes] = CID.decodeFirst(section)
      } catch {
        throw malformed('a section has no CID')
      }
      yield { cid, bytes }
    }
  } finally {
    await reader.cancel()
  }
}
