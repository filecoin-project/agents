/**
 * Build the inner CAR of an encrypted upload from a file or folder, in two
 * passes, so no plaintext is written anywhere:
 *
 *   pass 1  the UnixFS importer, with the `unixfs-v1-2025` profile and an
 *           anonymous wrapping directory, computes the DAG. dag-pb nodes are
 *           kept in memory; leaf bytes are not.
 *   pass 2  every leaf is read again at its offset and emitted in layout order.
 *
 * The caller owns the file system and the walk. It lists the entries itself,
 * so its own rules (dotfiles, symlinks, special files) decide what goes in.
 * It names the wrapper's entry explicitly, and it reads bytes through a small
 * {@link InputSource}. Pass 2 checks the bytes it reads against the plan.
 * See {@link emitInnerCar} for the limits of change detection.
 *
 * Ported from filecoin-pin's `src/common/unixfs-car-payload.ts` on
 * `feat/encryption-v2`. Errors name an entry by its position, never its path.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/feat/encryption-v2/src/common/unixfs-car-payload.ts
 * @see https://github.com/ipfs/specs/pull/499
 * @module
 */

import {
  type Cid,
  DAG_PB_CODEC,
  equalBytes,
  SHA256_CODE,
  sha256,
} from '@filecoin-project/unixfs/cid'
import {
  type ImportCandidate,
  type ImportOptions,
  importUnixfs,
  type WritableBlockstore,
} from '@filecoin-project/unixfs/importer'
import { varintLength, writeVarint } from '@filecoin-project/unixfs/varint'
import { errorCode } from '../errors.ts'
import {
  CHUNK_SIZE,
  ENVELOPE_PROBE_BYTES,
  FEE_MAX_CHUNK_COUNT,
  FEE_MAX_ENCODED_OBJECT_SIZE,
  FEE_TAG_SIZE,
} from '../internal/constants.ts'
import { InnerCarError, InputError } from '../internal/error-classes.ts'
import {
  type CarLayout,
  DEFAULT_MAX_METADATA_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  isUnsafeName,
  layout,
  limitOption,
  type MetadataNode,
  type NameOptions,
} from './layout.ts'

/**
 * One entry inside a folder input, as the caller's walk lists it. The path is
 * relative to the folder, with `/` separators: `a.jpg`, `raw`, `raw/b.jpg`.
 */
export type InputEntry =
  | {
      /** A directory. */
      type: 'directory'
      /** Its path inside the folder. */
      path: string
    }
  | {
      /** A regular file. */
      type: 'file'
      /** Its path inside the folder. */
      path: string
      /** Its size in bytes, from the walk. */
      size: number
    }

/**
 * The input to pack: one file, or a folder and its walked entries. `name` is
 * the wrapper's one entry, the name a reader restores. The CLI passes
 * `basename(resolve(input))`, never a display name.
 */
export type InnerCarInput =
  | {
      /** A single file. */
      type: 'file'
      /** The file's name. */
      name: string
      /** Its size in bytes. */
      size: number
    }
  | {
      /** A folder. */
      type: 'directory'
      /** The folder's name. */
      name: string
      /** Everything inside it that goes into the upload, from the caller's walk. */
      entries: readonly InputEntry[]
    }

/** Options for {@link InputSource.stream}. */
export interface StreamOptions {
  /**
   * Aborted when pass 1 fails and stops reading. A source whose pending read
   * can't end on `return()`, such as an async generator's, ends it here, so
   * the failure reaches the caller without waiting for that read.
   * See {@link https://developer.mozilla.org/docs/Web/API/AbortSignal | AbortSignal}.
   */
  signal: AbortSignal
}

/** How the packer reads the input's bytes. The caller implements it over its file system. */
export interface InputSource {
  /**
   * Every byte of one file, in order, for pass 1.
   *
   * @param path - The file's path inside the folder, as listed, or `''` for a single-file input.
   * @param options - The signal that stops the read when pass 1 fails.
   */
  stream(path: string, options: StreamOptions): AsyncIterable<Uint8Array>
  /**
   * `length` bytes of one file from `offset`, for pass 2. Fewer bytes mean the
   * file shrank. A read past the file's end returns only the bytes up to it:
   * after its leaves, pass 2 reads one byte at each file's planned end, to see
   * that the file didn't grow.
   *
   * @param path - The file's path inside the folder, as listed, or `''` for a single-file input.
   * @param offset - Byte offset in the file.
   * @param length - Bytes to read.
   */
  read(path: string, offset: number, length: number): Promise<Uint8Array>
  /**
   * Optional zero-copy alternative to {@link read} for pass 2: read up to
   * `length` bytes from `offset` directly into `target` starting at
   * `targetOffset`, returning the number of bytes read. When present,
   * {@link emitInnerCar} reads each leaf straight into its CAR section buffer
   * instead of allocating a temporary buffer and copying it.
   *
   * @param path - The file's path inside the folder, as listed, or `''` for a single-file input.
   * @param offset - Byte offset in the file.
   * @param target - Destination buffer receiving the bytes.
   * @param targetOffset - Starting offset inside `target`.
   * @param length - Maximum bytes to read.
   */
  readInto?(
    path: string,
    offset: number,
    target: Uint8Array,
    targetOffset: number,
    length: number
  ): Promise<number>
  /**
   * Optional hint that {@link read} returns an owned buffer per call and is
   * safe to overlap concurrently across leaves and files. When omitted or
   * `false`, {@link emitInnerCar} calls `read` sequentially so sources that
   * reuse one scratch buffer stay safe while SHA-256 verification still runs
   * concurrently.
   */
  readonly concurrentReads?: boolean | undefined
}

/** Options for {@link planInnerCar}. */
export interface PlanOptions extends NameOptions {
  /**
   * The largest upload, in bytes, this inner CAR may become once wrapped:
   * `total + overhead(total)` must fit. The files alone are checked before any
   * hashing. Defaults to no limit.
   */
  maxBytes?: number | undefined
  /** Bytes the caller adds around an inner CAR of `carBytes`, such as `wrapOverhead`. Defaults to none. */
  overhead?: ((carBytes: number) => number) | undefined
  /**
   * The most bytes of metadata, the CAR header and every dag-pb section, the
   * inner CAR may hold. Defaults to {@link DEFAULT_MAX_METADATA_BYTES}, the
   * default of this package's readers, `unpackInnerCar` and `openArchive`, so
   * that every upload written with the default opens in them with default
   * options. A larger value needs the same `maxMetadataBytes` on every read.
   * The share link viewer has limits of its own: it also refuses an archive
   * of more than 10,000 entries, which this doesn't check.
   *
   * @see https://github.com/FilOzone/filecoin-encryption-viewer/blob/c108264fdc3abfd68f9d59310434b536980865a3/src/car-archive.ts
   */
  maxMetadataBytes?: number | undefined
  /**
   * The most bytes the input's files may add up to: what a full restore
   * writes. Checked against the walk's sizes before any hashing, and against
   * the sizes pass 1 actually read. Defaults to
   * {@link DEFAULT_MAX_OUTPUT_BYTES}, the restore default, so a deduplicated
   * input that fits in one upload still restores with default options. A
   * full restore with `unpackInnerCar` or `decryptToSink` needs a
   * `maxOutputBytes` at least as large as what the upload restores, its
   * files' total size, not this cap. `openArchive` reads one file at a time
   * and has no such limit.
   */
  maxOutputBytes?: number | undefined
  /**
   * How many files pass 1 reads and imports concurrently. Defaults to `4` so
   * open file handles and buffered leaves stay bounded. Callers with a
   * handle-managed filesystem source can raise this for multi-file directories.
   */
  fileConcurrency?: number | undefined
}

/** The result of pass 1: everything pass 2 needs, and the exact plaintext length. */
export interface InnerCarPlan {
  /** The inner root: the wrapping directory's CID. Keep it private: it is the plaintext root CID. */
  root: Cid
  /** The CID of the input itself, the wrapper's one link. It matches a plain put of the same input. */
  entryCid: Cid
  /** The input's own name, the wrapper's one entry. */
  name: string
  /** Whether the input is a directory. */
  isDirectory: boolean
  /** Every dag-pb node by CID string. */
  nodes: Map<string, MetadataNode>
  /** The block order and byte offsets. */
  layout: CarLayout
  /** Exact inner CAR length, known before any byte is emitted: FEE's `plaintext_length`. */
  contentLength: number
  /**
   * For each wrapper-relative file path in the layout, the path the source
   * reads it by and its 1-based position in the caller's list, the only way
   * errors refer to it.
   */
  sources: Map<string, { path: string; position: number }>
}

const entryError = (code: string, entry: number, what: string): InputError =>
  new InputError(code, `${what} (entry #${entry})`)

/** A file to import: its wrapper-relative path, its source path, size, and position. */
interface PlannedFile {
  path: string
  source: string
  size: number
  position: number
}

/**
 * Check the input: a safe wrapper name, safe segments, no path twice, and no
 * entry under a file.
 * Positions count from 1 in the caller's entry list; a single file is #1.
 */
function checkInput(
  input: InnerCarInput,
  options: NameOptions
): { dirs: string[]; files: PlannedFile[] } {
  if (isUnsafeName(input.name, options)) {
    throw new InputError(
      'unsafe-name',
      'The input has a name that cannot be restored safely'
    )
  }
  if (input.type === 'file') {
    if (!(Number.isSafeInteger(input.size) && input.size >= 0)) {
      throw entryError('bad-entries', 1, 'An entry has an invalid size')
    }
    return {
      dirs: [],
      files: [{ path: input.name, source: '', size: input.size, position: 1 }],
    }
  }
  const dirs = [input.name]
  const files: PlannedFile[] = []
  const seen = new Set<string>()
  input.entries.forEach((entry, i) => {
    const position = i + 1
    for (const segment of entry.path.split('/')) {
      // `\` is a separator on Windows, so such a name couldn't be restored safely there.
      if (isUnsafeName(segment, options)) {
        throw entryError(
          'unsafe-name',
          position,
          'An entry has a name that cannot be restored safely'
        )
      }
    }
    if (seen.has(entry.path))
      throw entryError('bad-entries', position, 'An entry is listed twice')
    seen.add(entry.path)
    const path = `${input.name}/${entry.path}`
    if (entry.type === 'directory') {
      dirs.push(path)
      return
    }
    if (!(Number.isSafeInteger(entry.size) && entry.size >= 0)) {
      throw entryError('bad-entries', position, 'An entry has an invalid size')
    }
    files.push({ path, source: entry.path, size: entry.size, position })
  })
  // A file can't hold entries.
  const filePaths = new Set(files.map((f) => f.source))
  input.entries.forEach((entry, i) => {
    const segments = entry.path.split('/')
    for (let end = 1; end < segments.length; end++) {
      if (filePaths.has(segments.slice(0, end).join('/')))
        throw entryError('bad-entries', i + 1, 'An entry sits under a file')
    }
  })
  return { dirs, files }
}

/** An input file whose size or bytes differ from what the walk or pass 1 saw. */
const changedError = (position: number): InputError =>
  entryError(
    'changed',
    position,
    'An input file changed during encryption; run again'
  )

/**
 * Whether FEE can encode an inner CAR of `carBytes`: its ciphertext, a 16-byte
 * tag per 256 KiB chunk included, and a header budgeted at the most FEE
 * allows (`MAX_ENVELOPE_SIZE`), within FEE's `MAX_ENCODED_OBJECT_SIZE`.
 *
 * @internal
 * @param carBytes - The inner CAR's length.
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope#security-and-limits
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0120.md
 */
export function feeFits(carBytes: number): boolean {
  if (!Number.isSafeInteger(carBytes) || carBytes < 0) return false
  const chunks = carBytes === 0 ? 1 : Math.ceil(carBytes / CHUNK_SIZE)
  if (chunks > FEE_MAX_CHUNK_COUNT) return false
  const ciphertext = carBytes + chunks * FEE_TAG_SIZE
  return (
    Number.isSafeInteger(ciphertext) &&
    ciphertext + ENVELOPE_PROBE_BYTES <= FEE_MAX_ENCODED_OBJECT_SIZE
  )
}

/** How many leaves pass 1 hashes at once, as filecoin-pin does. */
const HASH_CONCURRENCY = 8

/**
 * How many files pass 1 reads at once, keeping open file handles and buffered
 * leaves bounded.
 */
const FILE_CONCURRENCY = 4

/**
 * Pass 1: compute the DAG and its byte layout, reading every file once. The
 * caller walks the input with its own rules; this checks only the names.
 *
 * @param input - A single file, or a folder with its entries, and the name to restore it under.
 * @param source - Reads the files' bytes.
 * @param options - The size cap and the name rules.
 * @throws {InputError} `bad-entries`, `unsafe-name`, `unreadable`, `changed` when a file's size differs from the one listed, or `too-large`. Messages name an entry by its position only.
 * @throws {RangeError} When a limit option is not a whole number of at least 0.
 */
export async function planInnerCar(
  input: InnerCarInput,
  source: InputSource,
  options: PlanOptions = {}
): Promise<InnerCarPlan> {
  const { name } = input
  const isDirectory = input.type === 'directory'
  const { dirs, files } = checkInput(input, options)
  const maxBytes = limitOption(
    'maxBytes',
    options.maxBytes,
    Number.POSITIVE_INFINITY
  )
  const maxOutputBytes = limitOption(
    'maxOutputBytes',
    options.maxOutputBytes,
    DEFAULT_MAX_OUTPUT_BYTES
  )
  const maxMetadataBytes = limitOption(
    'maxMetadataBytes',
    options.maxMetadataBytes,
    DEFAULT_MAX_METADATA_BYTES
  )
  const fileConcurrency =
    options.fileConcurrency === undefined
      ? FILE_CONCURRENCY
      : options.fileConcurrency
  if (!(Number.isSafeInteger(fileConcurrency) && fileConcurrency >= 1)) {
    throw new RangeError(
      `fileConcurrency must be a whole number of at least 1, got ${fileConcurrency}`
    )
  }
  const overhead = options.overhead ?? (() => 0)
  const tooBig = (what: string, bytes: number): InputError =>
    new InputError(
      'too-large',
      `${what} is ${bytes} bytes. Encrypted, it needs up to ${bytes + overhead(bytes)} bytes, more than the ${maxBytes} bytes one upload can hold`
    )
  const inputBytes = files.reduce((sum, f) => sum + f.size, 0)
  if (inputBytes > maxOutputBytes) {
    throw new InputError(
      'too-large',
      `The input is ${inputBytes} bytes, more than the ${maxOutputBytes} bytes a reader restores by default`
    )
  }
  if (inputBytes + overhead(inputBytes) > maxBytes)
    throw tooBig('The input', inputBytes)

  const nodes = new Map<string, MetadataNode>()
  const blockstore: WritableBlockstore = {
    put(cid, bytes) {
      if (cid.code === DAG_PB_CODEC) {
        nodes.set(cid.toString(), { cid, bytes })
      }
    },
  }
  const abort = new AbortController()
  async function* read(file: PlannedFile): AsyncGenerator<Uint8Array> {
    if (abort.signal.aborted) return
    let bytes = 0
    try {
      for await (const chunk of source.stream(file.source, {
        signal: abort.signal,
      })) {
        if (abort.signal.aborted) return
        bytes += chunk.length
        // A file that grew is refused at the first extra chunk, not hashed to its end.
        if (bytes > file.size) {
          const failure = changedError(file.position)
          abort.abort(failure)
          throw failure
        }
        yield chunk
      }
      if (abort.signal.aborted) return
      // A file that changed size since the walk would pack bytes the caller never listed.
      if (bytes !== file.size) {
        const failure = changedError(file.position)
        abort.abort(failure)
        throw failure
      }
    } catch (error) {
      if (abort.signal.aborted && error !== abort.signal.reason) return
      const failure =
        error instanceof InputError
          ? error
          : entryError(
              'unreadable',
              file.position,
              `Cannot read an input entry: ${errorCode(error)}`
            )
      if (!abort.signal.aborted) abort.abort(failure)
      throw failure
    }
  }
  function* candidates(): Generator<ImportCandidate> {
    for (const path of dirs) yield { path }
    for (const file of files) yield { path: file.path, content: read(file) }
  }
  const importerOptions: ImportOptions = {
    wrapWithDirectory: true,
    blockWriteConcurrency: HASH_CONCURRENCY,
    fileImportConcurrency: fileConcurrency,
    signal: abort.signal,
  }
  let root: Cid | undefined
  let entryCid: Cid | undefined
  try {
    for await (const imported of importUnixfs(
      candidates(),
      blockstore,
      importerOptions
    )) {
      const { cid } = imported
      if (imported.path === name) entryCid = cid
      root = cid
    }
  } catch (error) {
    if (!abort.signal.aborted) abort.abort(error)
    if (error instanceof InputError) throw error
    throw new InputError(
      'unreadable',
      `The input cannot be packed: ${errorCode(error)}`
    )
  }
  if (root == null || entryCid == null)
    throw new InputError('bad-entries', 'The importer produced no root')
  let lay: CarLayout
  try {
    lay = layout(root, nodes, options)
  } catch (error) {
    if (error instanceof InnerCarError)
      throw new InputError(
        'bad-entries',
        `The input cannot be packed: ${error.code}`
      )
    throw error
  }
  if (lay.total + overhead(lay.total) > maxBytes)
    throw tooBig('The packed input', lay.total)
  if (!feeFits(lay.total)) {
    throw new InputError(
      'too-large',
      `The packed input is ${lay.total} bytes, more than FEE encodes in one upload: ${FEE_MAX_ENCODED_OBJECT_SIZE} bytes, its header and chunk tags included`
    )
  }
  const last = lay.metadata.at(-1)
  const metadataBytes =
    last == null ? lay.header.length : last.offset + last.len
  if (metadataBytes > maxMetadataBytes) {
    throw new InputError(
      'too-large',
      `The input's tree needs ${metadataBytes} bytes of metadata, more than the ${maxMetadataBytes} bytes a reader accepts by default. Split it into smaller uploads`
    )
  }
  return {
    root,
    entryCid,
    name,
    isDirectory,
    nodes,
    layout: lay,
    contentLength: lay.total,
    sources: new Map(
      files.map((f) => [f.path, { path: f.source, position: f.position }])
    ),
  }
}

/** Target size for coalescing small CAR sections before yielding. */
const EMIT_BATCH_BYTES = CHUNK_SIZE

/** Maximum leaf verifications running concurrently during pass 2. */
const EMIT_HASH_CONCURRENCY = 8

/** Maximum leaf reads running concurrently when `source.concurrentReads` is true. */
const EMIT_READ_CONCURRENCY = 16

/** Maximum total leaf bytes buffered in flight during pass 2. */
const EMIT_MAX_AHEAD_BYTES = 16 * 1024 * 1024

/** Maximum concurrent end-of-file growth checks when `source.concurrentReads` is true. */
const GROWTH_CHECK_CONCURRENCY = 32

/**
 * Emit the inner CAR in layout order. Pass 2 checks each leaf against its
 * planned CID and compares every repeated copy before emitting the leaf.
 * After the last leaf, it tries to read one byte at each file's planned end.
 *
 * Change detection is best effort. A file can grow after its own end check
 * while another file's check runs. The CAR still contains the planned bytes.
 * Use a stable source if you need a snapshot of the whole tree.
 *
 * @param plan - The result of {@link planInnerCar}.
 * @param source - Reads the files' bytes.
 * @throws {InputError} `changed` if a read differs from the plan, or `unreadable` if a read fails.
 */
export async function* emitInnerCar(
  plan: InnerCarPlan,
  source: InputSource
): AsyncGenerator<Uint8Array> {
  // Batch header + metadata + small leaf sections into ~256 KiB chunks to avoid
  // yielding tiny 3-byte varints and 36-byte CIDs through downstream streams.
  let pending: Uint8Array[] = [plan.layout.header]
  let pendingBytes = plan.layout.header.length
  const flush = (): Uint8Array => {
    if (pending.length === 1) {
      const only = pending[0] as Uint8Array
      pending = []
      pendingBytes = 0
      return only
    }
    const out = new Uint8Array(pendingBytes)
    let pos = 0
    for (const part of pending) {
      out.set(part, pos)
      pos += part.length
    }
    pending = []
    pendingBytes = 0
    return out
  }
  const pushOrFlush = (chunk: Uint8Array): Uint8Array[] => {
    const ready: Uint8Array[] = []
    if (pendingBytes > 0 && pendingBytes + chunk.length > EMIT_BATCH_BYTES) {
      ready.push(flush())
    }
    if (chunk.length >= EMIT_BATCH_BYTES) {
      ready.push(chunk)
    } else {
      pending.push(chunk)
      pendingBytes += chunk.length
    }
    return ready
  }

  for (const { cid } of plan.layout.metadata) {
    const node = plan.nodes.get(cid.toString())
    if (node == null)
      throw new InputError('bad-entries', 'A metadata node vanished')
    const sectionLen = cid.bytes.length + node.bytes.length
    const prefixLen = varintLength(sectionLen)
    const section = new Uint8Array(prefixLen + sectionLen)
    writeVarint(section, 0, sectionLen)
    section.set(cid.bytes, prefixLen)
    section.set(node.bytes, prefixLen + cid.bytes.length)
    for (const out of pushOrFlush(section)) yield out
  }

  const readAt = async (
    path: string,
    offset: number,
    length: number
  ): Promise<Uint8Array> => {
    const file = plan.sources.get(path)
    if (file == null) throw new InputError('bad-entries', 'A leaf has no file')
    try {
      return await source.read(file.path, offset, length)
    } catch (error) {
      throw entryError(
        'unreadable',
        file.position,
        `Cannot read an input file: ${errorCode(error)}`
      )
    }
  }
  const changed = (path: string): InputError =>
    changedError(plan.sources.get(path)?.position ?? 0)

  const readSection = async (
    cid: Cid,
    leafLen: number,
    path: string,
    offset: number
  ): Promise<{ section: Uint8Array; payload: Uint8Array }> => {
    const sectionLen = cid.bytes.length + leafLen
    const prefixLen = varintLength(sectionLen)
    const dataStart = prefixLen + cid.bytes.length
    // Single owned allocation holding varint + CID + leaf bytes. When `readInto`
    // is provided, leaf bytes land straight in `section` with no intermediate copy.
    const section = new Uint8Array(prefixLen + sectionLen)
    writeVarint(section, 0, sectionLen)
    section.set(cid.bytes, prefixLen)
    if (source.readInto) {
      const file = plan.sources.get(path)
      if (file == null)
        throw new InputError('bad-entries', 'A leaf has no file')
      let bytesRead: number
      try {
        bytesRead = await source.readInto(
          file.path,
          offset,
          section,
          dataStart,
          leafLen
        )
      } catch (error) {
        throw entryError(
          'unreadable',
          file.position,
          `Cannot read an input file: ${errorCode(error)}`
        )
      }
      if (bytesRead !== leafLen) throw changed(path)
    } else {
      const raw = await readAt(path, offset, leafLen)
      if (raw.length !== leafLen) throw changed(path)
      section.set(raw, dataStart)
    }
    return { section, payload: section.subarray(dataStart) }
  }

  const verifyDigest = async (
    cid: Cid,
    payload: Uint8Array,
    targetPath: string
  ): Promise<void> => {
    // Every leaf comes from the importer's sha2-256 profile, never identity.
    if (
      cid.multihash.code !== SHA256_CODE ||
      !equalBytes(await sha256(payload), cid.multihash.digest)
    ) {
      throw changed(targetPath)
    }
  }

  const leaves = plan.layout.leaves
  if (source.concurrentReads === true) {
    // Concurrent read + SHA-256 verification pipeline, yielding in exact layout order.
    const inflight: { promise: Promise<Uint8Array>; bytes: number }[] = []
    let inflightBytes = 0
    const processLeaf = async (
      leaf: (typeof leaves)[number]
    ): Promise<Uint8Array> => {
      const [target, ...repeats] = leaf.targets
      if (target == null)
        throw new InputError('bad-entries', 'A leaf has no file')
      const { section, payload } = await readSection(
        leaf.cid,
        leaf.len,
        target.path,
        target.fileOffset
      )
      await Promise.all([
        verifyDigest(leaf.cid, payload, target.path),
        ...repeats.map(async (repeat) => {
          const again = await readAt(repeat.path, repeat.fileOffset, leaf.len)
          if (!equalBytes(again, payload)) throw changed(repeat.path)
        }),
      ])
      return section
    }
    try {
      for (const leaf of leaves) {
        const promise = processLeaf(leaf)
        promise.catch(() => undefined)
        inflight.push({ promise, bytes: leaf.len })
        inflightBytes += leaf.len
        while (
          inflight.length >= EMIT_READ_CONCURRENCY ||
          (inflightBytes >= EMIT_MAX_AHEAD_BYTES && inflight.length > 0)
        ) {
          const head = inflight.shift() as (typeof inflight)[number]
          inflightBytes -= head.bytes
          const section = await head.promise
          for (const out of pushOrFlush(section)) yield out
        }
      }
      while (inflight.length > 0) {
        const head = inflight.shift() as (typeof inflight)[number]
        inflightBytes -= head.bytes
        const section = await head.promise
        for (const out of pushOrFlush(section)) yield out
      }
    } finally {
      for (const item of inflight) item.promise.catch(() => undefined)
      inflight.length = 0
    }
  } else {
    // Sequential source reads (safe for sources that reuse one scratch buffer)
    // overlapped with concurrent SHA-256 verification in exact layout order.
    const inflight: { promise: Promise<Uint8Array>; bytes: number }[] = []
    let inflightBytes = 0
    try {
      for (const leaf of leaves) {
        const [target, ...repeats] = leaf.targets
        if (target == null)
          throw new InputError('bad-entries', 'A leaf has no file')
        const { section, payload } = await readSection(
          leaf.cid,
          leaf.len,
          target.path,
          target.fileOffset
        )
        // A leaf the input repeats is emitted once: each other place must still hold the same bytes.
        for (const repeat of repeats) {
          const again = await readAt(repeat.path, repeat.fileOffset, leaf.len)
          if (!equalBytes(again, payload)) throw changed(repeat.path)
        }
        const promise = verifyDigest(leaf.cid, payload, target.path).then(
          () => section
        )
        promise.catch(() => undefined)
        inflight.push({ promise, bytes: leaf.len })
        inflightBytes += leaf.len
        while (
          inflight.length >= EMIT_HASH_CONCURRENCY ||
          (inflightBytes >= EMIT_MAX_AHEAD_BYTES && inflight.length > 0)
        ) {
          const head = inflight.shift() as (typeof inflight)[number]
          inflightBytes -= head.bytes
          const verified = await head.promise
          for (const out of pushOrFlush(verified)) yield out
        }
      }
      while (inflight.length > 0) {
        const head = inflight.shift() as (typeof inflight)[number]
        inflightBytes -= head.bytes
        const verified = await head.promise
        for (const out of pushOrFlush(verified)) yield out
      }
    } finally {
      for (const item of inflight) item.promise.catch(() => undefined)
      inflight.length = 0
    }
  }

  if (pendingBytes > 0) yield flush()

  // Check for growth after all leaf reads, including repeated leaves.
  if (source.concurrentReads === true && plan.layout.files.size > 1) {
    const queue: Promise<void>[] = []
    try {
      for (const [path, file] of plan.layout.files) {
        const check = readAt(path, file.size, 1).then((extra) => {
          if (extra.length > 0) throw changed(path)
        })
        check.catch(() => undefined)
        queue.push(check)
        if (queue.length >= GROWTH_CHECK_CONCURRENCY) {
          await (queue.shift() as Promise<void>)
        }
      }
      while (queue.length > 0) {
        await (queue.shift() as Promise<void>)
      }
    } finally {
      for (const check of queue) check.catch(() => undefined)
      queue.length = 0
    }
  } else {
    for (const [path, file] of plan.layout.files) {
      if ((await readAt(path, file.size, 1)).length > 0) throw changed(path)
    }
  }
}
