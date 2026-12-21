/**
 * Read an inner CAR in one streaming pass and hand its one entry to a sink.
 *
 * The dag-pb nodes arrive first, so the whole tree (names, sizes, which leaf
 * goes where) is known before the first data byte. The unpacker checks every
 * block against its CID, refuses unsafe names before the sink sees any, and
 * then hands each leaf to every file position that uses it as it streams
 * past. Memory is bounded by the metadata plus one leaf.
 *
 * The caller owns the file system: the {@link UnpackSink} creates the tree,
 * under a partial path, and writes bytes at offsets. It publishes the output
 * only after this resolves, and removes it on any failure.
 *
 * Ported from filecoin-pin's `src/common/unixfs-car-unpack.ts` on
 * `feat/encryption-v2`, which checks leaves; this one checks dag-pb nodes too.
 * Errors name no entry and no CID.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/unixfs-car-unpack.ts
 * @module
 */

import {
  type Cid,
  DAG_PB_CODEC,
  decodeCidPrefix,
  equalCidBytes,
  RAW_CODEC,
} from '@filecoin-project/unixfs/cid'
import { type ByteSource, iterate } from '../internal/bytes.ts'
import {
  checkHeaderLength,
  parseCarHeader,
  readVarint,
  verifyBlock,
  wrappedEntry,
} from '../internal/car-blocks.ts'
import { InnerCarError } from '../internal/error-classes.ts'
import {
  type CarLayout,
  DEFAULT_MAX_METADATA_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_TOTAL_PATH_BYTES,
  DEFAULT_MAX_VISITS,
  type LayoutOptions,
  type LeafPlacement,
  layout,
  limitOption,
  MAX_LEAF_BYTES,
  type MetadataNode,
} from './layout.ts'

/** The tree inside an inner CAR, known before any data byte. */
export interface UnpackTree {
  /** The input's own name, the wrapper's one entry. */
  name: string
  /** Whether the entry is a file or a directory. */
  kind: 'file' | 'directory'
  /** Directory paths, parents first, each starting with `name`. Empty for a file. */
  dirs: string[]
  /** File paths and sizes, in tree order, each starting with `name`. */
  files: { path: string; size: number }[]
  /** The sum of every file's size: the bytes the sink must find room for. */
  bytes: number
}

/** Where an unpacked entry goes. The caller implements it over its file system. */
export interface UnpackSink {
  /**
   * Called once, after every dag-pb node checks out and before any leaf
   * arrives. Create every directory and every file, empty and at its final
   * size or not, under a partial path.
   *
   * @param tree - The entry's tree.
   */
  begin(tree: UnpackTree): Promise<void> | void
  /**
   * Write one checked leaf's bytes into a file. A leaf the input repeats is
   * written to each of its places.
   *
   * @param path - The file's path, as `begin` listed it.
   * @param offset - Byte offset in the file.
   * @param bytes - The bytes. Don't keep them past the call.
   */
  write(path: string, offset: number, bytes: Uint8Array): Promise<void> | void
}

/** What an unpack wrote. */
export interface UnpackResult {
  /** The input's own name. */
  name: string
  /** Whether the entry is a file or a directory. */
  kind: 'file' | 'directory'
  /** Files written. */
  files: number
  /** Directories written, the entry itself included. */
  dirs: number
  /** Leaf bytes written, a repeated leaf counted once per place. */
  bytes: number
}

/** The name rules and limits of {@link unpackInnerCar}. */
export interface UnpackOptions extends LayoutOptions {
  /**
   * The most bytes of metadata to hold in memory: the CAR header and every
   * dag-pb section, varints and CIDs included. Defaults to
   * {@link DEFAULT_MAX_METADATA_BYTES}. A raw leaf doesn't count.
   */
  maxMetadataBytes?: number | undefined
  /**
   * The most bytes the sink may be asked to write: the sum of every file's
   * size. A repeated leaf counts at every place it goes, so a small CAR can
   * describe a huge tree. Checked before `begin`. Defaults to
   * {@link DEFAULT_MAX_OUTPUT_BYTES}. A caller that writes to disk should
   * pass the free space it has.
   */
  maxOutputBytes?: number | undefined
}

/** The tree the sink sees, from the layout. */
function treeOf(lay: CarLayout): UnpackTree {
  const { name, kind } = wrappedEntry(lay)
  const files = [...lay.files].map(([path, file]) => ({
    path,
    size: file.size,
  }))
  return {
    name,
    kind,
    dirs: lay.dirs,
    files,
    bytes: files.reduce((sum, f) => sum + f.size, 0),
  }
}

const EMPTY = new Uint8Array(0)

/**
 * Single-chunk streaming cursor over a byte source. Each read copies into an
 * exact-sized owned buffer before pulling the next chunk, so reused scratch
 * buffers and 1-byte chunks stay O(1) memory and each section's declared
 * length can be checked before its body is buffered.
 */
class SectionReader {
  readonly #source: AsyncIterator<Uint8Array>
  #chunk: Uint8Array = EMPTY
  #pos = 0
  /** Whether the source has ended. */
  ended = false

  constructor(source: AsyncIterator<Uint8Array>) {
    this.#source = source
  }

  async #refill(): Promise<boolean> {
    while (this.#pos >= this.#chunk.length) {
      if (this.ended) return false
      const { done, value } = await this.#source.next()
      if (done === true) {
        this.ended = true
        return false
      }
      if (value.length > 0) {
        this.#chunk = value
        this.#pos = 0
        return true
      }
    }
    return true
  }

  /** Read an unsigned CAR varint, or undefined at a clean end of stream. */
  async readVarint(): Promise<[value: number, bytes: Uint8Array] | undefined> {
    if (this.#pos < this.#chunk.length) {
      const b0 = this.#chunk[this.#pos] as number
      if (b0 < 0x80) {
        const bytes = new Uint8Array(1)
        bytes[0] = b0
        this.#pos++
        return [b0, bytes]
      }
      const fast = readVarint(this.#chunk, this.#pos)
      if (fast != null) {
        const [value, len] = fast
        const bytes = new Uint8Array(
          this.#chunk.subarray(this.#pos, this.#pos + len)
        )
        this.#pos += len
        return [value, bytes]
      }
    }
    const buf = new Uint8Array(VARINT_BYTES)
    let len = 0
    while (len < VARINT_BYTES) {
      if (!(await this.#refill())) {
        if (len === 0) return undefined
        throw cutShort()
      }
      const byte = this.#chunk[this.#pos++] as number
      buf[len++] = byte
      if (byte < 0x80) break
    }
    const bytes = buf.subarray(0, len)
    const parsed = readVarint(bytes, 0)
    if (parsed == null) throw cutShort()
    return [parsed[0], bytes]
  }

  /** Read up to `n` bytes into a fresh owned buffer without failing on EOF. */
  async readUpTo(n: number): Promise<Uint8Array> {
    const avail = this.#chunk.length - this.#pos
    if (avail >= n) {
      const out = new Uint8Array(this.#chunk.subarray(this.#pos, this.#pos + n))
      this.#pos += n
      return out
    }
    const out = new Uint8Array(n)
    let filled = 0
    while (filled < n && (await this.#refill())) {
      const take = Math.min(n - filled, this.#chunk.length - this.#pos)
      out.set(this.#chunk.subarray(this.#pos, this.#pos + take), filled)
      this.#pos += take
      filled += take
    }
    return filled === n ? out : out.subarray(0, filled)
  }

  /** Fill `target` from `offset` to its end, throwing if the source ends short. */
  async readInto(target: Uint8Array, offset = 0): Promise<void> {
    let filled = offset
    const need = target.length - filled
    if (need > 0 && this.#chunk.length - this.#pos >= need) {
      target.set(this.#chunk.subarray(this.#pos, this.#pos + need), filled)
      this.#pos += need
      return
    }
    while (filled < target.length) {
      if (!(await this.#refill())) throw cutShort()
      const take = Math.min(
        target.length - filled,
        this.#chunk.length - this.#pos
      )
      target.set(this.#chunk.subarray(this.#pos, this.#pos + take), filled)
      this.#pos += take
      filled += take
    }
  }
}

const cutShort = (): InnerCarError =>
  new InnerCarError('truncated', 'The inner CAR is cut short or malformed')

/** The most bytes a section's varint takes. */
const VARINT_BYTES = 8

/** The most bytes a section's CID takes: a CIDv1 with a 64-byte digest fits. */
const CID_BYTES = 96

/** Normalized limits for {@link unpackInnerCar}. */
export interface ResolvedUnpackOptions {
  /** Maximum metadata bytes allowed in memory. */
  maxMetadataBytes: number
  /** Maximum total restored file bytes allowed. */
  maxOutputBytes: number
  /** Maximum graph visits during layout. */
  maxVisits: number
  /** Maximum total entries allowed. */
  maxEntries: number
  /** Maximum combined UTF-8 path bytes allowed. */
  maxTotalPathBytes: number
  /** Whether to enforce Windows filename rules. */
  windows?: boolean | undefined
}

/**
 * Unpack an inner CAR into `sink`, checking every block on the way. Each
 * section's declared length is checked against the limits before its body is
 * read: the metadata budget for the header and the dag-pb sections, the
 * layout's leaf length for a raw one.
 *
 * @param source - The inner CAR: the plaintext `decrypt` releases.
 * @param sink - Creates the tree and writes the bytes.
 * @param options - The name rules and limits. Set `windows` when the sink writes to a Windows file system.
 * @throws {InnerCarError} When the CAR isn't a valid metadata-first payload or breaks a limit: `layout-limit`, `bad-version`, `bad-roots`, `not-metadata-first`, `bad-codec`, `bad-hash`, `block-mismatch`, `out-of-order`, `truncated`, `unsafe-name`, `not-unixfs`, `not-one-entry`, `bad-tree`. An error from the sink or the source passes through unchanged.
 * @throws {RangeError} When a limit option is not a whole number of at least 0.
 */
export async function unpackInnerCar(
  source: ByteSource,
  sink: UnpackSink,
  options: UnpackOptions = {}
): Promise<UnpackResult> {
  const resolved = checkUnpackOptions(options)
  const input = iterate(source)
  const reader = new SectionReader(input)
  try {
    return await unpackSections(reader, sink, resolved)
  } catch (error) {
    // Release the source's reader, so a caller can cancel it. A failure to close never replaces the error that stopped the unpack.
    if (!reader.ended) await input.return(undefined).catch(() => undefined)
    throw error
  }
}

/**
 * Validate and normalize unpack limit options before any byte is read or any
 * key is asked for.
 *
 * @param options - The unpack options.
 * @throws {RangeError} For the first limit that isn't a whole number of at least 0.
 */
export function checkUnpackOptions(
  options: UnpackOptions
): ResolvedUnpackOptions {
  return {
    maxMetadataBytes: limitOption(
      'maxMetadataBytes',
      options.maxMetadataBytes,
      DEFAULT_MAX_METADATA_BYTES
    ),
    maxOutputBytes: limitOption(
      'maxOutputBytes',
      options.maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES
    ),
    maxVisits: limitOption('maxVisits', options.maxVisits, DEFAULT_MAX_VISITS),
    maxEntries: limitOption(
      'maxEntries',
      options.maxEntries,
      Number.POSITIVE_INFINITY
    ),
    maxTotalPathBytes: limitOption(
      'maxTotalPathBytes',
      options.maxTotalPathBytes,
      DEFAULT_MAX_TOTAL_PATH_BYTES
    ),
    windows: options.windows,
  }
}

/** Read the CAR header: a CARv1 with one root, exactly as the profile writes it, within the metadata budget. Returns the root and the header's length. */
async function readHeader(
  reader: SectionReader,
  maxBytes: number
): Promise<{ root: Cid; length: number }> {
  const prefix = await reader.readVarint()
  if (prefix == null) throw cutShort()
  const [bodyLength, varintBytes] = prefix
  const length = varintBytes.length + bodyLength
  checkHeaderLength(length, maxBytes)
  const header = new Uint8Array(length)
  header.set(varintBytes)
  await reader.readInto(header, varintBytes.length)
  return { root: parseCarHeader(header, varintBytes.length), length }
}

const overBudget = (maxBytes: number): InnerCarError =>
  new InnerCarError(
    'layout-limit',
    `The inner CAR's metadata is over ${maxBytes} bytes`
  )

/** Maximum leaf hashes verified concurrently during unpack. */
const UNPACK_VERIFY_CONCURRENCY = 8

/** Maximum leaf bytes queued for concurrent verification during unpack. */
const UNPACK_VERIFY_MAX_BYTES = 8 * 1024 * 1024

/** The body of {@link unpackInnerCar}, over the section reader. */
async function unpackSections(
  reader: SectionReader,
  sink: UnpackSink,
  options: ResolvedUnpackOptions
): Promise<UnpackResult> {
  const { maxMetadataBytes, maxOutputBytes } = options
  const header = await readHeader(reader, maxMetadataBytes)
  const { root } = header
  let metadataBytes = header.length
  const nodes = new Map<string, MetadataNode>()
  const arrived: string[] = []
  let lay: CarLayout | undefined
  let tree: UnpackTree | undefined
  let expected: LeafPlacement[] = []
  let next = 0
  let bytesWritten = 0

  const startData = async (firstLeaf: boolean): Promise<void> => {
    try {
      lay = layout(root, nodes, options)
    } catch (error) {
      // At the first leaf every node must have arrived: one still missing means the order is wrong.
      if (
        firstLeaf &&
        error instanceof InnerCarError &&
        error.code === 'truncated'
      ) {
        throw new InnerCarError(
          'not-metadata-first',
          'A leaf arrived before every dag-pb node: the CAR is not metadata-first, or is cut short'
        )
      }
      throw error
    }
    if (lay.metadata.length !== nodes.size) {
      throw new InnerCarError(
        'bad-tree',
        'The inner CAR holds a dag-pb node its tree does not use'
      )
    }
    // The order the layout computes, as openArchive requires: both readers accept the same CARs.
    if (!lay.metadata.every(({ cid }, i) => cid.toString() === arrived[i])) {
      throw new InnerCarError(
        'not-metadata-first',
        'The dag-pb nodes are not in the order an encrypted put writes them'
      )
    }
    tree = treeOf(lay)
    if (tree.bytes > maxOutputBytes) {
      throw new InnerCarError(
        'layout-limit',
        `The inner CAR restores ${tree.bytes} bytes, more than the ${maxOutputBytes} allowed`
      )
    }
    expected = lay.leaves
    await sink.begin(tree)
  }

  interface PendingLeaf {
    leaf: LeafPlacement
    bytes: Uint8Array
    verified: Promise<void>
  }
  const verifyQueue: PendingLeaf[] = []
  let queuedBytes = 0
  const flushOne = async (): Promise<void> => {
    const item = verifyQueue.shift() as PendingLeaf
    queuedBytes -= item.bytes.length
    await item.verified
    for (const target of item.leaf.targets) {
      await sink.write(target.path, target.fileOffset, item.bytes)
      bytesWritten += item.bytes.length
    }
  }
  const flushAll = async (): Promise<void> => {
    while (verifyQueue.length > 0) {
      await flushOne()
    }
  }

  // The loop ends only once the source has: FEE verifies the final chunk at the end of its stream.
  // Reads stay inside the section, so nothing past the last one is pulled before the sink has it.
  try {
    for (;;) {
      const prefix = await reader.readVarint()
      if (prefix == null) break
      const [length, varintBytes] = prefix
      const head = await reader.readUpTo(Math.min(length, CID_BYTES))
      let cid: Cid
      try {
        cid = decodeCidPrefix(head).cid
      } catch {
        throw cutShort()
      }
      const blockLength = length - cid.bytes.length
      const extra = head.subarray(cid.bytes.length)
      const readBody = async (): Promise<Uint8Array> => {
        const bytes = new Uint8Array(blockLength)
        bytes.set(extra)
        await reader.readInto(bytes, extra.length)
        return bytes
      }
      if (cid.code === DAG_PB_CODEC) {
        if (lay != null) {
          throw new InnerCarError(
            'not-metadata-first',
            'A dag-pb block follows the first leaf: the CAR is not metadata-first'
          )
        }
        metadataBytes += varintBytes.length + length
        if (metadataBytes > maxMetadataBytes) throw overBudget(maxMetadataBytes)
        const key = cid.toString()
        if (nodes.has(key)) {
          throw new InnerCarError(
            'bad-tree',
            'The inner CAR holds a dag-pb node twice'
          )
        }
        const bytes = await readBody()
        await verifyBlock(cid, bytes)
        nodes.set(key, { cid, bytes })
        arrived.push(key)
        continue
      }
      if (cid.code !== RAW_CODEC)
        throw new InnerCarError(
          'bad-codec',
          'The inner CAR holds a block of another codec'
        )
      if (lay == null) await startData(true)
      const leaf = expected[next]
      next++
      if (leaf == null || !equalCidBytes(leaf.cid, cid)) {
        await flushAll()
        throw new InnerCarError(
          'out-of-order',
          'A leaf arrived out of order: the CAR is not metadata-first'
        )
      }
      // The layout caps a leaf at MAX_LEAF_BYTES, so this bounds what one read buffers.
      if (blockLength !== leaf.len || blockLength > MAX_LEAF_BYTES) {
        await flushAll()
        throw new InnerCarError(
          'bad-tree',
          'A leaf has another size than its file node says'
        )
      }
      const bytes = await readBody()
      const verified = verifyBlock(cid, bytes)
      verified.catch(() => undefined)
      verifyQueue.push({ leaf, bytes, verified })
      queuedBytes += bytes.length
      while (
        verifyQueue.length >= UNPACK_VERIFY_CONCURRENCY ||
        queuedBytes >= UNPACK_VERIFY_MAX_BYTES ||
        next === expected.length
      ) {
        if (verifyQueue.length === 0) break
        await flushOne()
      }
    }
    await flushAll()
  } finally {
    for (const item of verifyQueue) item.verified.catch(() => undefined)
    verifyQueue.length = 0
  }
  // Only directories and empty files: no leaf ever arrived.
  if (lay == null) await startData(false)
  if (next !== expected.length) {
    throw new InnerCarError(
      'truncated',
      `The inner CAR is cut short: ${next} of ${expected.length} leaves arrived`
    )
  }
  const done = tree as UnpackTree
  return {
    name: done.name,
    kind: done.kind,
    files: done.files.length,
    dirs: done.dirs.length,
    bytes: bytesWritten,
  }
}
