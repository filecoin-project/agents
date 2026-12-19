/**
 * Zero-dependency UnixFS importer implementing the IPIP-499 `unixfs-v1-2025`
 * profile: CIDv1, SHA2-256, raw leaves, fixed 1 MiB chunks, balanced file
 * trees (`maxChildrenPerNode = 1024`), `links-first` DAG-PB encoding, and
 * `block-bytes` HAMT directory sharding at 256 KiB (fanout 256, murmur3).
 *
 * Fixes upstream `ipfs-unixfs-importer` issues:
 * - Directory order independence (`ipfs/js-ipfs-unixfs#509`): listing a
 *   directory after its children merges metadata without dropping children.
 * - No orphan empty-directory or unreachable single-chunk raw blocks.
 * - Strict `/` path splitting without `\/` backslash escaping.
 * - Prompt cancellation of active file streams on error or `AbortSignal`.
 * - Explicit errors on file/directory path conflicts instead of silent drops.
 *
 * @see https://github.com/ipfs/specs/pull/499
 * @see https://specs.ipfs.tech/unixfs/
 * @module
 */

import { type Cid, DAG_PB_CODEC, hashBlock, RAW_CODEC } from './cid.ts'
import { dagPbEncodedLength, encodeDagPb, type PBLinkInput } from './dag-pb.ts'
import { UnixFSError } from './errors.ts'
import {
  encodeHamtBitfield,
  HamtBucket,
  hamtPrefix,
  MAX_HAMT_FANOUT_BITS,
  MIN_HAMT_FANOUT_BITS,
} from './hamt.ts'
import {
  DEFAULT_DIRECTORY_MODE,
  DEFAULT_FILE_MODE,
  encodeUnixfs,
  HAMT_HASH_MURMUR3_X64_64,
  type UnixFSData,
  type UnixFSTime,
} from './unixfs.ts'
import { MAX_UINT32 } from './varint.ts'
import { isUint8Array, toLocalUint8Array } from './wire.ts'

/** IPIP-499 `unixfs-v1-2025` fixed chunk size (1 MiB). */
export const UNIXFS_V1_2025_CHUNK_SIZE = 1_048_576

/** IPIP-499 `unixfs-v1-2025` balanced tree fanout (1,024 children per file node). */
export const UNIXFS_V1_2025_MAX_CHILDREN = 1_024

/** IPIP-499 `unixfs-v1-2025` flat-to-HAMT directory block size threshold (256 KiB). */
export const UNIXFS_V1_2025_SHARD_SPLIT_THRESHOLD = 262_144

/** IPIP-499 `unixfs-v1-2025` HAMT shard fanout bits (`2^8 = 256`). */
export const UNIXFS_V1_2025_SHARD_FANOUT_BITS = 8

/** Minimal blockstore sink accepted by the importer. */
export interface WritableBlockstore {
  /** Persist a block keyed by its CID. */
  put(cid: Cid, bytes: Uint8Array): unknown
}

/**
 * File bytes accepted by {@link importBytes} and {@link importUnixfs}.
 *
 * - Keep a direct `Uint8Array` unchanged until the importer yields the file
 *   entry or the single-file helper resolves.
 * - A sync or async iterable can reuse its scratch buffer when the importer
 *   calls `next()` again.
 * - A Web `ReadableStream` producer must leave each chunk unchanged after
 *   `enqueue()`. The stream can pull again before the importer reads the chunk.
 */
export type ByteSource =
  | Uint8Array
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>

/** A file input passed to {@link importUnixfs}. */
export interface FileCandidate {
  /** Optional slash-separated path (e.g. `docs/readme.md`). */
  path?: string | undefined
  /** File bytes. See {@link ByteSource} for when you can reuse a buffer. */
  content: ByteSource
  /** Optional POSIX file mode bits. */
  mode?: number | undefined
  /** Optional modification timestamp. */
  mtime?: UnixFSTime | undefined
}

/** An explicit directory input passed to {@link importUnixfs}. */
export interface DirectoryCandidate {
  /** Slash-separated directory path (e.g. `docs/empty`). */
  path: string
  content?: undefined
  /** Optional POSIX directory mode bits. */
  mode?: number | undefined
  /** Optional modification timestamp. */
  mtime?: UnixFSTime | undefined
}

/** Any candidate accepted by {@link importUnixfs}. */
export type ImportCandidate = FileCandidate | DirectoryCandidate

/** Options for {@link importUnixfs} and its single-entry helpers. */
export interface ImportOptions {
  /** Fixed chunk size in bytes. Defaults to {@link UNIXFS_V1_2025_CHUNK_SIZE} (1 MiB). */
  chunkSize?: number | undefined
  /** Maximum links per intermediate file node. Defaults to {@link UNIXFS_V1_2025_MAX_CHILDREN} (1,024). */
  maxChildrenPerNode?: number | undefined
  /** Flat directory serialized block threshold in bytes before HAMT sharding. Defaults to {@link UNIXFS_V1_2025_SHARD_SPLIT_THRESHOLD} (256 KiB). */
  shardSplitThresholdBytes?: number | undefined
  /** HAMT shard fanout exponent (`fanout = 2^bits`). Defaults to {@link UNIXFS_V1_2025_SHARD_FANOUT_BITS} (8 -> 256). */
  shardFanoutBits?: number | undefined
  /** Wrap all imported entries in an anonymous root directory (`path: ''`). Defaults to `false`. */
  wrapWithDirectory?: boolean | undefined
  /** Maximum chunks hashed and written concurrently per file. Defaults to `8`. */
  blockWriteConcurrency?: number | undefined
  /** Maximum files imported concurrently. Defaults to `32`. */
  fileImportConcurrency?: number | undefined
  /** Optional abort signal cancelling the import and any active file streams. */
  signal?: AbortSignal | undefined
}

/** One yielded entry from {@link importUnixfs}. */
export interface ImportResult {
  /** Content identifier of the imported block or root node. */
  cid: Cid
  /** Normalized slash-separated path (`''` for an anonymous wrapper directory or unnamed file). */
  path: string
  /** Decoded UnixFS metadata for dag-pb nodes, or `undefined` for raw leaves. */
  unixfs?: UnixFSData | undefined
  /** Cumulative DAG size in bytes (used as `Tsize` in parent links). */
  size: bigint
}

interface ResolvedOptions {
  chunkSize: number
  maxChildrenPerNode: number
  shardSplitThresholdBytes: number
  shardFanoutBits: number
  wrapWithDirectory: boolean
  blockWriteConcurrency: number
  fileImportConcurrency: number
}

function positiveInt(
  name: string,
  value: number | undefined,
  fallback: number
): number {
  const v = value ?? fallback
  if (!Number.isSafeInteger(v) || v < 1) {
    throw new RangeError(`${name} must be a positive integer`)
  }
  return v
}

function resolveOptions(options: ImportOptions): ResolvedOptions {
  const shardFanoutBits = positiveInt(
    'shardFanoutBits',
    options.shardFanoutBits,
    UNIXFS_V1_2025_SHARD_FANOUT_BITS
  )
  if (
    shardFanoutBits < MIN_HAMT_FANOUT_BITS ||
    shardFanoutBits > MAX_HAMT_FANOUT_BITS
  ) {
    throw new RangeError(
      `shardFanoutBits must be an integer in [${MIN_HAMT_FANOUT_BITS}, ${MAX_HAMT_FANOUT_BITS}] (fanout 8..1024)`
    )
  }
  const maxChildrenPerNode = positiveInt(
    'maxChildrenPerNode',
    options.maxChildrenPerNode,
    UNIXFS_V1_2025_MAX_CHILDREN
  )
  if (maxChildrenPerNode < 2) {
    throw new RangeError('maxChildrenPerNode must be an integer >= 2')
  }
  const shardSplitThresholdBytes =
    options.shardSplitThresholdBytes ?? UNIXFS_V1_2025_SHARD_SPLIT_THRESHOLD
  if (
    !Number.isSafeInteger(shardSplitThresholdBytes) ||
    shardSplitThresholdBytes < 0
  ) {
    throw new RangeError(
      'shardSplitThresholdBytes must be a non-negative integer'
    )
  }
  return {
    chunkSize: positiveInt(
      'chunkSize',
      options.chunkSize,
      UNIXFS_V1_2025_CHUNK_SIZE
    ),
    maxChildrenPerNode,
    shardSplitThresholdBytes,
    shardFanoutBits,
    wrapWithDirectory: options.wrapWithDirectory ?? false,
    blockWriteConcurrency: positiveInt(
      'blockWriteConcurrency',
      options.blockWriteConcurrency,
      8
    ),
    fileImportConcurrency: positiveInt(
      'fileImportConcurrency',
      options.fileImportConcurrency,
      32
    ),
  }
}

function normalizeMode(
  mode: number | undefined,
  isDir: boolean
): number | undefined {
  if (mode === undefined) return undefined
  if (!Number.isInteger(mode) || mode < 0 || mode > MAX_UINT32) {
    throw new RangeError('UnixFS mode must be an unsigned 32-bit integer')
  }
  const masked = mode & 0xfff
  const fallback = isDir ? DEFAULT_DIRECTORY_MODE : DEFAULT_FILE_MODE
  return masked === fallback ? undefined : masked
}

/**
 * Split a candidate path strictly on `/`, ignoring empty segments and `.`.
 * Never treats `\/` as an escaped slash, and rejects `..`, NUL bytes, and
 * ill-formed UTF-16 surrogates.
 */
function splitPath(path: string | undefined): string[] {
  if (path === undefined || path === '') return []
  if (path.includes('\0')) {
    throw new UnixFSError(
      'invalid-input',
      'Import path segment cannot contain NUL bytes'
    )
  }
  if (!path.isWellFormed()) {
    throw new UnixFSError(
      'invalid-input',
      'Import path segment must be well-formed UTF-16'
    )
  }
  const raw = path.split('/')
  let clean = true
  for (let i = 0; i < raw.length; i++) {
    const segment = raw[i] as string
    if (segment === '..') {
      throw new UnixFSError(
        'invalid-input',
        'Import path segment cannot be ".."'
      )
    }
    if (segment === '' || segment === '.') {
      clean = false
    }
  }
  if (clean) return raw
  const segments: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const segment = raw[i] as string
    if (segment !== '' && segment !== '.') {
      segments.push(segment)
    }
  }
  return segments
}

function linkAbort(outer?: AbortSignal): {
  controller: AbortController
  dispose: () => void
} {
  const controller = new AbortController()
  if (outer === undefined) {
    return { controller, dispose: () => undefined }
  }
  if (outer.aborted) {
    controller.abort(outer.reason)
    return { controller, dispose: () => undefined }
  }
  // An earlier listener can stop the outer event with stopImmediatePropagation().
  // A dependent signal dispatches its own abort event.
  const signal = AbortSignal.any([outer])
  const onAbort = (): void => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    dispose: () => signal.removeEventListener('abort', onAbort),
  }
}

/**
 * Single-listener abort gate shared across an import so waiting promises do
 * not churn `EventTarget.addEventListener` / `removeEventListener` per chunk.
 */
class AbortGate {
  readonly signal: AbortSignal
  readonly #waiters = new Set<(reason: unknown) => void>()
  readonly #onAbort: () => void

  constructor(signal: AbortSignal) {
    this.signal = signal
    this.#onAbort = () => {
      const reason = signal.reason
      for (const reject of this.#waiters) reject(reason)
      this.#waiters.clear()
    }
    if (!signal.aborted) {
      signal.addEventListener('abort', this.#onAbort, { once: true })
    }
  }

  /** Register a cleanup callback fired once if `signal` aborts. */
  onAbort(callback: (reason: unknown) => void): () => void {
    if (this.signal.aborted) {
      callback(this.signal.reason)
      return () => undefined
    }
    this.#waiters.add(callback)
    return () => {
      this.#waiters.delete(callback)
    }
  }

  /** Reject immediately if `signal` aborts before `promise` settles. */
  race<T>(promise: PromiseLike<T>): Promise<T> {
    const p = Promise.resolve(promise)
    if (this.signal.aborted) {
      p.catch(() => undefined)
      return Promise.reject(this.signal.reason)
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (reason: unknown): void => {
        p.catch(() => undefined)
        reject(reason)
      }
      this.#waiters.add(onAbort)
      p.then(
        (value) => {
          this.#waiters.delete(onAbort)
          resolve(value)
        },
        (error) => {
          this.#waiters.delete(onAbort)
          reject(error)
        }
      )
    })
  }

  /** Detach the single `AbortSignal` listener when the import finishes. */
  dispose(): void {
    this.signal.removeEventListener('abort', this.#onAbort)
    this.#waiters.clear()
  }
}

async function putBlock(
  blockstore: WritableBlockstore,
  cid: Cid,
  block: Uint8Array,
  gate: AbortGate
): Promise<void> {
  gate.signal.throwIfAborted()
  const pending = blockstore.put(cid, block)
  if (
    pending != null &&
    (typeof pending === 'object' || typeof pending === 'function') &&
    typeof (pending as PromiseLike<unknown>).then === 'function'
  ) {
    await gate.race(pending as PromiseLike<unknown>)
  }
  gate.signal.throwIfAborted()
}

/**
 * Iterate a `ReadableStream`, `AsyncIterable`, or `Iterable` while cancelling
 * or closing promptly on `gate.signal` abort or early exit.
 */
async function* iterateSource<T>(
  source: Iterable<T> | AsyncIterable<T> | ReadableStream<T>,
  gate: AbortGate
): AsyncGenerator<T> {
  const signal = gate.signal
  signal.throwIfAborted()
  if (source == null || typeof source !== 'object') {
    throw new UnixFSError(
      'invalid-input',
      'Expected an iterable, AsyncIterable, or ReadableStream'
    )
  }
  let next: () => Promise<IteratorResult<T>>
  let close: (reason?: unknown) => void
  let release: (() => void) | undefined

  if (source instanceof ReadableStream) {
    const reader = source.getReader()
    release = () => {
      try {
        reader.releaseLock()
      } catch {
        // Lock already released.
      }
    }
    next = () => reader.read() as Promise<IteratorResult<T>>
    close = (reason) => {
      Promise.resolve(reader.cancel(reason)).catch(() => undefined)
      release?.()
    }
  } else if (Symbol.asyncIterator in source) {
    const iterator = source[Symbol.asyncIterator]()
    next = () => iterator.next()
    close = () => {
      try {
        Promise.resolve(iterator.return?.()).catch(() => undefined)
      } catch {
        // Best-effort close on abort or failure.
      }
    }
  } else if (Symbol.iterator in source) {
    for (const item of source) {
      signal.throwIfAborted()
      yield item
    }
    return
  } else {
    throw new UnixFSError(
      'invalid-input',
      'Expected an iterable, AsyncIterable, or ReadableStream'
    )
  }

  let closed = false
  const finish = (reason?: unknown): void => {
    if (closed) return
    closed = true
    close(reason)
  }
  const offAbort = gate.onAbort((reason) => {
    finish(reason)
  })
  try {
    for (;;) {
      signal.throwIfAborted()
      const step = await gate.race(next())
      if (step.done) {
        closed = true
        break
      }
      yield step.value
    }
  } finally {
    offAbort()
    finish(signal.aborted ? signal.reason : undefined)
    release?.()
  }
}

/**
 * Re-chunk any {@link ByteSource} into fixed-size `Uint8Array` chunks of
 * `chunkSize` bytes (with a final shorter chunk if needed, or one empty
 * `Uint8Array(0)` chunk for a 0-byte input).
 *
 * Always emits freshly owned `Uint8Array` buffers sized to the chunk (never
 * sharing a Node `Buffer` view or pinning a 1 MiB slab for a small final
 * chunk).
 */
async function* chunkBytes(
  source: ByteSource,
  chunkSize: number,
  gate: AbortGate
): AsyncGenerator<Uint8Array> {
  const signal = gate.signal
  if (isUint8Array(source)) {
    const bytes = toLocalUint8Array(source)
    signal.throwIfAborted()
    if (bytes.length === 0) {
      yield new Uint8Array(0)
      return
    }
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      signal.throwIfAborted()
      const end = Math.min(offset + chunkSize, bytes.length)
      yield new Uint8Array(bytes.subarray(offset, end))
    }
    return
  }

  const isWebStream = source instanceof ReadableStream
  let single: Uint8Array | undefined
  let buffer: Uint8Array | undefined
  let filled = 0
  let emitted = false

  for await (const part of iterateSource(source, gate)) {
    signal.throwIfAborted()
    if (!isUint8Array(part)) {
      throw new UnixFSError(
        'invalid-input',
        'File content chunks must be Uint8Array instances'
      )
    }
    const raw = toLocalUint8Array(part)
    let pos = 0
    while (pos < raw.length) {
      signal.throwIfAborted()
      const remaining = raw.length - pos
      if (single === undefined && filled === 0 && remaining >= chunkSize) {
        if (
          isWebStream &&
          pos === 0 &&
          raw.length === chunkSize &&
          raw.byteOffset === 0 &&
          raw.byteLength === raw.buffer.byteLength
        ) {
          // ReadableStream producers enqueue immutable snapshots; a standalone exact-size buffer needs no copy.
          yield raw
        } else {
          yield new Uint8Array(raw.subarray(pos, pos + chunkSize))
        }
        emitted = true
        pos += chunkSize
        continue
      }
      if (single === undefined && filled === 0) {
        // Hold a single short chunk without allocating a full `chunkSize` slab.
        if (
          isWebStream &&
          pos === 0 &&
          raw.byteOffset === 0 &&
          raw.byteLength === raw.buffer.byteLength
        ) {
          single = raw
        } else {
          single = new Uint8Array(raw.subarray(pos))
        }
        break
      }
      if (buffer === undefined) {
        buffer = new Uint8Array(chunkSize)
        if (single !== undefined) {
          buffer.set(single, 0)
          filled = single.length
          single = undefined
        }
      }
      const take = Math.min(chunkSize - filled, remaining)
      buffer.set(raw.subarray(pos, pos + take), filled)
      filled += take
      pos += take
      if (filled === chunkSize) {
        yield buffer
        buffer = undefined
        filled = 0
        emitted = true
      }
    }
  }

  signal.throwIfAborted()
  if (single !== undefined) {
    yield single
  } else if (filled > 0 && buffer !== undefined) {
    yield new Uint8Array(buffer.subarray(0, filled))
  } else if (!emitted) {
    yield new Uint8Array(0)
  }
}

/**
 * Synchronously slice a `Uint8Array` into fixed-size owned chunks so
 * `mapOrdered` can take its zero-promise sync-iterable fast path.
 */
function* chunkUint8ArraySync(
  bytes: Uint8Array,
  chunkSize: number,
  signal: AbortSignal
): Generator<Uint8Array> {
  signal.throwIfAborted()
  if (bytes.length === 0) {
    yield new Uint8Array(0)
    return
  }
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    signal.throwIfAborted()
    const end = Math.min(offset + chunkSize, bytes.length)
    yield new Uint8Array(bytes.subarray(offset, end))
  }
}

/**
 * Map `source` through `run` with up to `concurrency` tasks in flight,
 * yielding results in submission order without blocking a ready head behind a
 * slow upstream iterator, and cancelling siblings on error, abort, or early exit.
 */
async function* mapOrdered<TIn, TOut>(
  source: Iterable<TIn> | AsyncIterable<TIn> | ReadableStream<TIn>,
  concurrency: number,
  controller: AbortController,
  gate: AbortGate,
  run: (item: TIn, index: number) => Promise<TOut>
): AsyncGenerator<TOut> {
  interface QueueEntry {
    promise: Promise<TOut>
    settled: boolean
    value?: TOut
  }

  const signal = controller.signal
  if (source == null || typeof source !== 'object') {
    throw new UnixFSError(
      'invalid-input',
      'Expected an iterable, AsyncIterable, or ReadableStream'
    )
  }
  const isSyncIterable =
    !(source instanceof ReadableStream) &&
    !(Symbol.asyncIterator in source) &&
    Symbol.iterator in source

  const queue: QueueEntry[] = []
  let firstError: { value: unknown } | undefined
  let sourceDone = false
  let finishedNormally = false
  let index = 0

  const recordFailure = (error: unknown): void => {
    if (firstError === undefined) {
      firstError = { value: error }
      controller.abort(error)
    }
  }

  const rethrowIfFailed = (): void => {
    if (firstError !== undefined) throw firstError.value
  }

  const enqueue = (item: TIn): void => {
    let promise: Promise<TOut>
    try {
      promise = run(item, index++)
    } catch (error) {
      recordFailure(error)
      return
    }
    const entry: QueueEntry = { promise, settled: false }
    promise.then(
      (value) => {
        entry.settled = true
        entry.value = value
      },
      (error) => {
        entry.settled = true
        recordFailure(error)
      }
    )
    queue.push(entry)
  }

  if (isSyncIterable) {
    const syncIter = source[Symbol.iterator]()
    try {
      while (!sourceDone || queue.length > 0) {
        rethrowIfFailed()
        signal.throwIfAborted()

        while (!sourceDone && queue.length < concurrency) {
          const step = syncIter.next()
          if (step.done) {
            sourceDone = true
          } else {
            enqueue(step.value)
            rethrowIfFailed()
          }
        }

        if (queue.length === 0) break

        const head = queue.shift() as QueueEntry
        if (head.settled) {
          rethrowIfFailed()
          yield head.value as TOut
          continue
        }
        const value = await gate.race(head.promise)
        rethrowIfFailed()
        signal.throwIfAborted()
        yield value
      }
      rethrowIfFailed()
      finishedNormally = true
    } catch (error) {
      recordFailure(error)
      throw firstError === undefined ? error : firstError.value
    } finally {
      if (!finishedNormally) {
        if (firstError === undefined) {
          controller.abort(
            new UnixFSError('aborted', 'UnixFS import cancelled')
          )
        }
        for (const entry of queue) {
          entry.promise.catch(() => undefined)
        }
        queue.length = 0
        if (!sourceDone) {
          try {
            syncIter.return?.()
          } catch {
            // Best-effort close on early exit.
          }
        }
      }
    }
    return
  }

  const iterator = iterateSource(source, gate)[Symbol.asyncIterator]()
  let pendingStep: Promise<IteratorResult<TIn>> | undefined

  const startPull = (): Promise<IteratorResult<TIn>> => {
    if (pendingStep === undefined) {
      const step = iterator.next()
      step.catch(recordFailure)
      pendingStep = step
    }
    return pendingStep
  }

  const consumeStep = (step: IteratorResult<TIn>): void => {
    pendingStep = undefined
    if (step.done) {
      sourceDone = true
    } else {
      enqueue(step.value)
    }
  }

  try {
    while (!sourceDone || queue.length > 0) {
      rethrowIfFailed()
      signal.throwIfAborted()

      if (queue.length > 0 && (queue[0] as QueueEntry).settled) {
        const head = queue.shift() as QueueEntry
        rethrowIfFailed()
        yield head.value as TOut
        continue
      }

      if (queue.length === 0) {
        const step = await gate.race(startPull())
        rethrowIfFailed()
        consumeStep(step)
        continue
      }

      if (sourceDone || queue.length >= concurrency) {
        const head = queue.shift() as QueueEntry
        const value = await gate.race(head.promise)
        rethrowIfFailed()
        signal.throwIfAborted()
        yield value
        continue
      }

      const head = queue[0] as QueueEntry
      const pull = startPull()
      const winner = await gate.race(
        Promise.race([
          head.promise.then(
            (value) => ({ kind: 'head' as const, value }),
            (error) => {
              recordFailure(error)
              return { kind: 'error' as const }
            }
          ),
          pull.then(
            (step) => ({ kind: 'step' as const, step }),
            (error) => {
              recordFailure(error)
              return { kind: 'error' as const }
            }
          ),
        ])
      )
      rethrowIfFailed()
      if (winner.kind === 'head') {
        queue.shift()
        signal.throwIfAborted()
        yield winner.value
      } else if (winner.kind === 'step') {
        consumeStep(winner.step)
      }
    }
    rethrowIfFailed()
    finishedNormally = true
  } catch (error) {
    recordFailure(error)
    throw firstError === undefined ? error : firstError.value
  } finally {
    if (!finishedNormally) {
      const wasAborted = signal.aborted
      if (firstError === undefined) {
        controller.abort(new UnixFSError('aborted', 'UnixFS import cancelled'))
      }
      if (pendingStep !== undefined) {
        pendingStep.catch(() => undefined)
        pendingStep = undefined
      }
      for (const entry of queue) {
        entry.promise.catch(() => undefined)
      }
      queue.length = 0
      if (!sourceDone) {
        const closing = iterator.return(undefined).catch(() => undefined)
        if (!wasAborted && firstError === undefined) {
          await closing
        }
      }
    }
  }
}

interface DagNodeRef {
  cid: Cid
  /** Logical file byte length covered by this node (for parent `blockSizes`). */
  fileSize: bigint
  /** Cumulative DAG byte length covered by this node (for parent `Tsize`). */
  dagSize: bigint
  unixfs?: UnixFSData | undefined
  /** Raw block bytes kept only for single-leaf metadata wrapping. */
  block?: Uint8Array | undefined
}

async function importFileNode(
  candidate: FileCandidate,
  normalizedPath: string,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  controller: AbortController,
  gate: AbortGate
): Promise<ImportResult> {
  const signal = controller.signal
  const mode = normalizeMode(candidate.mode, false)
  const mtime = candidate.mtime
  const hasMetadata = candidate.mode !== undefined || mtime !== undefined

  // Fast path: single-chunk direct Uint8Array avoids async generator & queue machinery.
  if (isUint8Array(candidate.content)) {
    const raw = toLocalUint8Array(candidate.content)
    if (raw.length <= options.chunkSize) {
      signal.throwIfAborted()
      const owned = new Uint8Array(raw)
      if (hasMetadata) {
        const unixfs: UnixFSData = {
          type: 'file',
          data: owned.length > 0 ? owned : undefined,
          fileSize: BigInt(owned.length),
          blockSizes: [],
        }
        if (mode !== undefined) unixfs.mode = mode
        if (mtime !== undefined) unixfs.mtime = mtime
        const block = encodeDagPb(
          { data: encodeUnixfs(unixfs), links: [] },
          { sortLinks: false }
        )
        const cid = await hashBlock(block, DAG_PB_CODEC)
        await putBlock(blockstore, cid, block, gate)
        return {
          cid,
          path: normalizedPath,
          unixfs,
          size: BigInt(block.length),
        }
      }
      const cid = await hashBlock(owned, RAW_CODEC)
      await putBlock(blockstore, cid, owned, gate)
      return {
        cid,
        path: normalizedPath,
        size: BigInt(owned.length),
      }
    }
  }

  const chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array> = isUint8Array(
    candidate.content
  )
    ? chunkUint8ArraySync(
        toLocalUint8Array(candidate.content),
        options.chunkSize,
        signal
      )
    : chunkBytes(candidate.content, options.chunkSize, gate)

  const leafStream = mapOrdered(
    chunks,
    options.blockWriteConcurrency,
    controller,
    gate,
    async (chunk, idx): Promise<DagNodeRef> => {
      signal.throwIfAborted()
      const cid = await hashBlock(chunk, RAW_CODEC)
      const size = BigInt(chunk.length)
      if (hasMetadata && idx === 0) {
        return { cid, fileSize: size, dagSize: size, block: chunk }
      }
      await putBlock(blockstore, cid, chunk, gate)
      return { cid, fileSize: size, dagSize: size }
    }
  )

  const maxChildren = options.maxChildrenPerNode

  const reduceBatch = async (batch: DagNodeRef[]): Promise<DagNodeRef> => {
    signal.throwIfAborted()
    const blockSizes: bigint[] = []
    const links: PBLinkInput[] = []
    let totalFileSize = 0n
    let childrenDagSize = 0n
    for (const child of batch) {
      if (child.fileSize === 0n) continue
      blockSizes.push(child.fileSize)
      totalFileSize += child.fileSize
      childrenDagSize += child.dagSize
      links.push({
        hash: child.cid,
        name: '',
        tsize: child.dagSize,
      })
    }
    const unixfs: UnixFSData = {
      type: 'file',
      fileSize: totalFileSize,
      blockSizes,
    }
    if (mode !== undefined) unixfs.mode = mode
    if (mtime !== undefined) unixfs.mtime = mtime

    const block = encodeDagPb(
      { data: encodeUnixfs(unixfs), links },
      { sortLinks: false }
    )
    const cid = await hashBlock(block, DAG_PB_CODEC)
    await putBlock(blockstore, cid, block, gate)
    return {
      cid,
      fileSize: totalFileSize,
      dagSize: BigInt(block.length) + childrenDagSize,
      unixfs,
    }
  }

  // Streaming bottom-up balanced tree: levels[0] holds leaves, levels[k] holds
  // level-k parent nodes. Each level flushes a batch as soon as it reaches
  // `maxChildren`, matching `balanced({ maxChildrenPerNode })` identically in
  // O(log(N) * maxChildren) memory.
  const levels: DagNodeRef[][] = [[]]
  let leafCount = 0
  let firstLeaf: DagNodeRef | undefined

  const pushAtLevel = async (level: number, ref: DagNodeRef): Promise<void> => {
    let bucket = levels[level]
    if (bucket === undefined) {
      bucket = []
      levels[level] = bucket
    }
    bucket.push(ref)
    if (bucket.length === maxChildren) {
      levels[level] = []
      const parent = await reduceBatch(bucket)
      await pushAtLevel(level + 1, parent)
    }
  }

  for await (const leaf of leafStream) {
    try {
      signal.throwIfAborted()
      leafCount++
      if (leafCount === 1) {
        firstLeaf = leaf
        continue
      }
      if (leafCount === 2 && firstLeaf !== undefined) {
        if (hasMetadata && firstLeaf.block !== undefined) {
          await putBlock(blockstore, firstLeaf.cid, firstLeaf.block, gate)
          firstLeaf.block = undefined
        }
        await pushAtLevel(0, firstLeaf)
        firstLeaf = undefined
      }
      await pushAtLevel(0, leaf)
    } catch (error) {
      controller.abort(error)
      throw error
    }
  }

  if (leafCount === 1 && firstLeaf !== undefined) {
    if (hasMetadata) {
      const inlineData = firstLeaf.block ?? new Uint8Array(0)
      const unixfs: UnixFSData = {
        type: 'file',
        data: inlineData.length > 0 ? inlineData : undefined,
        fileSize: BigInt(inlineData.length),
        blockSizes: [],
      }
      if (mode !== undefined) unixfs.mode = mode
      if (mtime !== undefined) unixfs.mtime = mtime
      const block = encodeDagPb(
        { data: encodeUnixfs(unixfs), links: [] },
        { sortLinks: false }
      )
      const cid = await hashBlock(block, DAG_PB_CODEC)
      await putBlock(blockstore, cid, block, gate)
      return {
        cid,
        path: normalizedPath,
        unixfs,
        size: BigInt(block.length),
      }
    }
    return {
      cid: firstLeaf.cid,
      path: normalizedPath,
      size: firstLeaf.dagSize,
    }
  }

  // Flush remaining partial batches from bottom to top until one root remains.
  for (let level = 0; level < levels.length; level++) {
    const bucket = levels[level] as DagNodeRef[]
    if (bucket.length === 0) continue
    const hasHigher = levels.slice(level + 1).some((upper) => upper.length > 0)
    if (level > 0 && bucket.length === 1 && !hasHigher) {
      const root = bucket[0] as DagNodeRef
      return {
        cid: root.cid,
        path: normalizedPath,
        unixfs: root.unixfs,
        size: root.dagSize,
      }
    }
    levels[level] = []
    const parent = await reduceBatch(bucket)
    await pushAtLevel(level + 1, parent)
  }

  throw new UnixFSError('invalid-input', 'File import produced no root node')
}

interface TreeFile {
  readonly kind: 'file'
  readonly cid: Cid
  readonly size: bigint
}

interface TreeDir {
  readonly kind: 'dir'
  readonly path: string
  mode?: number | undefined
  mtime?: UnixFSTime | undefined
  readonly children: Map<string, TreeNode>
}

type TreeNode = TreeFile | TreeDir

function makeDir(path: string): TreeDir {
  return { kind: 'dir', path, children: new Map() }
}

function ensureDir(
  root: TreeDir,
  segments: readonly string[],
  count: number
): TreeDir {
  let current = root
  let path = ''
  for (let i = 0; i < count; i++) {
    const seg = segments[i] as string
    path = path === '' ? seg : `${path}/${seg}`
    const existing = current.children.get(seg)
    if (existing === undefined) {
      const dir = makeDir(path)
      current.children.set(seg, dir)
      current = dir
    } else if (existing.kind === 'dir') {
      current = existing
    } else {
      throw new UnixFSError(
        'path-conflict',
        `Cannot create entry under "${path}": a file already exists there`
      )
    }
  }
  return current
}

function insertDirectory(
  root: TreeDir,
  segments: readonly string[],
  mode: number | undefined,
  mtime: UnixFSTime | undefined
): void {
  const dir = ensureDir(root, segments, segments.length)
  if (mode !== undefined) dir.mode = mode
  if (mtime !== undefined) dir.mtime = mtime
}

function insertFile(
  root: TreeDir,
  segments: readonly string[],
  result: ImportResult
): void {
  const parent = ensureDir(root, segments, segments.length - 1)
  const leafName = segments[segments.length - 1] as string
  const existing = parent.children.get(leafName)
  if (existing !== undefined) {
    const leafPath =
      parent.path === '' ? leafName : `${parent.path}/${leafName}`
    throw new UnixFSError(
      'path-conflict',
      existing.kind === 'dir'
        ? `Cannot create file at "${leafPath}": a directory already exists there`
        : `Duplicate file path "${leafPath}"`
    )
  }
  parent.children.set(leafName, {
    kind: 'file',
    cid: result.cid,
    size: result.size,
  })
}

interface FlushedChild {
  name: string
  cid: Cid
  size: bigint
}

async function flushHamtBucket(
  bucket: HamtBucket<FlushedChild>,
  isRootShard: boolean,
  mode: number | undefined,
  mtime: UnixFSTime | undefined,
  blockstore: WritableBlockstore,
  gate: AbortGate
): Promise<{ cid: Cid; unixfs: UnixFSData; size: bigint }> {
  const signal = gate.signal
  const fanout = bucket.fanout
  const items = [...bucket.entries()]
  const links: PBLinkInput[] = new Array(items.length)
  const pendingSubs: Promise<void>[] = []
  let childrenSize = 0n

  for (let i = 0; i < items.length; i++) {
    signal.throwIfAborted()
    const [slot, child] = items[i] as [number, (typeof items)[number][1]]
    const prefix = hamtPrefix(slot, fanout)
    if (child.kind === 'bucket') {
      const idx = i
      pendingSubs.push(
        flushHamtBucket(
          child,
          false,
          undefined,
          undefined,
          blockstore,
          gate
        ).then((sub) => {
          links[idx] = {
            hash: sub.cid,
            name: prefix,
            tsize: sub.size,
          }
          childrenSize += sub.size
        })
      )
    } else {
      links[i] = {
        hash: child.value.cid,
        name: prefix + child.value.name,
        tsize: child.value.size,
      }
      childrenSize += child.value.size
    }
  }
  if (pendingSubs.length > 0) {
    await Promise.all(pendingSubs)
  }

  const bitfield = encodeHamtBitfield(bucket.occupiedSlots())
  const unixfs: UnixFSData = {
    type: 'hamt-sharded-directory',
    blockSizes: [],
    fanout: BigInt(fanout),
    hashType: HAMT_HASH_MURMUR3_X64_64,
  }
  if (bitfield.length > 0) unixfs.data = bitfield
  if (isRootShard) {
    if (mode !== undefined) unixfs.mode = mode
    if (mtime !== undefined) unixfs.mtime = mtime
  }

  // `bucket.entries()` yields ascending slots, so fixed-width uppercase hex
  // prefixes are already strictly ordered in UTF-8 byte order.
  const block = encodeDagPb(
    { data: encodeUnixfs(unixfs), links },
    { sortLinks: false }
  )
  const cid = await hashBlock(block, DAG_PB_CODEC)
  await putBlock(blockstore, cid, block, gate)
  return {
    cid,
    unixfs,
    size: BigInt(block.length) + childrenSize,
  }
}

async function* flushDirectory(
  dir: TreeDir,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  gate: AbortGate
): AsyncGenerator<ImportResult, FlushedChild> {
  const signal = gate.signal
  signal.throwIfAborted()
  const entries: FlushedChild[] = []
  let childrenSize = 0n

  for (const [name, child] of dir.children) {
    if (child.kind === 'dir') {
      const flushed = yield* flushDirectory(child, blockstore, options, gate)
      entries.push({ name, cid: flushed.cid, size: flushed.size })
      childrenSize += flushed.size
    } else {
      entries.push({ name, cid: child.cid, size: child.size })
      childrenSize += child.size
    }
  }

  const mode = normalizeMode(dir.mode, true)
  const mtime = dir.mtime

  const flatUnixfs: UnixFSData = {
    type: 'directory',
    blockSizes: [],
  }
  if (mode !== undefined) flatUnixfs.mode = mode
  if (mtime !== undefined) flatUnixfs.mtime = mtime

  const flatLinks: PBLinkInput[] = entries.map((entry) => ({
    hash: entry.cid,
    name: entry.name,
    tsize: entry.size,
  }))
  const flatData = encodeUnixfs(flatUnixfs)
  const flatLength = dagPbEncodedLength({ data: flatData, links: flatLinks })

  let result: ImportResult
  if (entries.length > 0 && flatLength > options.shardSplitThresholdBytes) {
    const bucket = new HamtBucket<FlushedChild>(options.shardFanoutBits)
    for (const entry of entries) {
      bucket.put(entry.name, entry)
    }
    const sharded = await flushHamtBucket(
      bucket,
      true,
      mode,
      mtime,
      blockstore,
      gate
    )
    result = {
      cid: sharded.cid,
      path: dir.path,
      unixfs: sharded.unixfs,
      size: sharded.size,
    }
  } else {
    const flatBlock = encodeDagPb(
      { data: flatData, links: flatLinks },
      { sortLinks: true }
    )
    const cid = await hashBlock(flatBlock, DAG_PB_CODEC)
    await putBlock(blockstore, cid, flatBlock, gate)
    result = {
      cid,
      path: dir.path,
      unixfs: flatUnixfs,
      size: BigInt(flatBlock.length) + childrenSize,
    }
  }

  signal.throwIfAborted()
  yield result
  return { name: '', cid: result.cid, size: result.size }
}

/**
 * Import files and directories into a UnixFS DAG using the IPIP-499
 * `unixfs-v1-2025` profile, persisting every block to `blockstore` and
 * yielding each imported file followed by directories bottom-up (root last).
 *
 * @param source - A single candidate, iterable, async iterable, or `ReadableStream` of candidates.
 * @param blockstore - Target blockstore receiving raw leaves and dag-pb nodes.
 * @param options - Profile, concurrency, wrapping, and cancellation options.
 * @throws {UnixFSError} On invalid input, path conflicts, or cancellation.
 */
export async function* importUnixfs(
  source:
    | ImportCandidate
    | Iterable<ImportCandidate>
    | AsyncIterable<ImportCandidate>
    | ReadableStream<ImportCandidate>,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
): AsyncGenerator<ImportResult> {
  const resolved = resolveOptions(options)
  const { controller, dispose } = linkAbort(options.signal)
  const signal = controller.signal
  const gate = new AbortGate(signal)

  const candidates:
    | Iterable<ImportCandidate>
    | AsyncIterable<ImportCandidate>
    | ReadableStream<ImportCandidate> =
    source instanceof ReadableStream ||
    Symbol.asyncIterator in source ||
    Symbol.iterator in source
      ? source
      : [source]

  const root = makeDir('')
  let unnamedCount = 0
  let totalCandidates = 0

  type PreparedTask =
    | { kind: 'dir'; segments: string[]; mode?: number; mtime?: UnixFSTime }
    | { kind: 'file'; segments: string[]; result: ImportResult }

  const runCandidate = async (
    candidate: ImportCandidate
  ): Promise<PreparedTask> => {
    signal.throwIfAborted()
    if (candidate.mode !== undefined) {
      normalizeMode(candidate.mode, candidate.content === undefined)
    }
    totalCandidates++
    const segments = splitPath(candidate.path)
    if (candidate.content !== undefined) {
      if (segments.length === 0) unnamedCount++
      const result = await importFileNode(
        candidate,
        segments.join('/'),
        blockstore,
        resolved,
        controller,
        gate
      )
      return { kind: 'file', segments, result }
    }
    if (candidate.path === undefined) {
      throw new UnixFSError(
        'invalid-input',
        'Import candidate must have content or path'
      )
    }
    return {
      kind: 'dir',
      segments,
      mode: candidate.mode,
      mtime: candidate.mtime,
    }
  }

  let completed = false
  try {
    for await (const item of mapOrdered(
      candidates,
      resolved.fileImportConcurrency,
      controller,
      gate,
      runCandidate
    )) {
      try {
        if (item.kind === 'dir') {
          insertDirectory(root, item.segments, item.mode, item.mtime)
          continue
        }
        if (item.segments.length > 0) {
          insertFile(root, item.segments, item.result)
        } else if (resolved.wrapWithDirectory) {
          throw new UnixFSError(
            'invalid-input',
            'wrapWithDirectory requires every file candidate to have a path'
          )
        }
        signal.throwIfAborted()
      } catch (error) {
        controller.abort(error)
        throw error
      }
      yield item.result
    }

    if (totalCandidates === 0 && !resolved.wrapWithDirectory) {
      completed = true
      return
    }
    if (unnamedCount > 0 && root.children.size === 0) {
      completed = true
      return
    }

    if (resolved.wrapWithDirectory || root.children.size === 0) {
      yield* flushDirectory(root, blockstore, resolved, gate)
      completed = true
      return
    }

    for (const child of root.children.values()) {
      if (child.kind === 'dir') {
        yield* flushDirectory(child, blockstore, resolved, gate)
      }
    }
    completed = true
  } catch (error) {
    controller.abort(error)
    throw error
  } finally {
    if (!completed) {
      controller.abort(new UnixFSError('aborted', 'UnixFS import cancelled'))
    }
    gate.dispose()
    dispose()
  }
}

async function importSingle(
  candidate: ImportCandidate,
  blockstore: WritableBlockstore,
  options: ImportOptions
): Promise<ImportResult> {
  let result: ImportResult | undefined
  for await (const entry of importUnixfs(candidate, blockstore, options)) {
    result = entry
    if (!options.wrapWithDirectory) break
  }
  if (result === undefined) {
    throw new UnixFSError('invalid-input', 'Nothing imported')
  }
  return result
}

/**
 * Import a single file candidate and return its {@link ImportResult}.
 *
 * Returns the imported file entry, or the wrapping root directory when
 * `options.wrapWithDirectory` is `true`.
 *
 * @param candidate - File candidate to import.
 * @param blockstore - Target blockstore.
 * @param options - Importer options.
 */
export function importFile(
  candidate: FileCandidate,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
): Promise<ImportResult> {
  return importSingle(candidate, blockstore, options)
}

/**
 * Import a raw byte buffer or stream as a single unnamed file.
 *
 * @param content - File bytes. See {@link ByteSource} for when you can reuse a buffer.
 * @param blockstore - Target blockstore.
 * @param options - Importer options.
 */
export function importBytes(
  content: ByteSource,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
): Promise<ImportResult> {
  return importSingle({ content }, blockstore, options)
}

/**
 * Import an empty directory candidate and return its {@link ImportResult}.
 *
 * Returns the imported directory entry, or the wrapping root directory when
 * `options.wrapWithDirectory` is `true`.
 *
 * @param candidate - Directory candidate to import.
 * @param blockstore - Target blockstore.
 * @param options - Importer options.
 */
export function importDirectory(
  candidate: DirectoryCandidate,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
): Promise<ImportResult> {
  return importSingle(candidate, blockstore, options)
}
