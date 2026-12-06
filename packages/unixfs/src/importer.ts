/**
 * Zero-dependency UnixFS importer implementing the IPIP-499 `unixfs-v1-2025`
 * profile: CIDv1, SHA2-256, raw leaves, fixed 1 MiB chunks, balanced file
 * trees (`maxChildrenPerNode = 1024`), `links-first` DAG-PB encoding, and
 * `block-bytes` HAMT directory sharding at 256 KiB (fanout 256, murmur3).
 *
 * Fixes upstream `ipfs-unixfs-importer` issues:
 * - Directory order independence (`ipfs/js-ipfs-unixfs#509`): listing a
 *   directory after its children merges metadata without dropping children.
 * - No orphan empty-directory blocks written to the blockstore.
 * - Strict `/` path splitting without `\/` backslash escaping.
 * - Prompt cancellation of active file streams on error or `AbortSignal`.
 * - Explicit errors on file/directory path conflicts instead of silent drops.
 *
 * @see https://github.com/ipfs/specs/pull/499
 * @see https://specs.ipfs.tech/unixfs/
 * @module
 */

import { type Cid, DAG_PB_CODEC, hashBlockMaybeSync, RAW_CODEC } from './cid.ts'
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
  unixfsEncodedLength,
} from './unixfs.ts'
import { isUint8Array, MAX_UINT32, toLocalUint8Array } from './wire.ts'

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

/** Byte stream accepted as a file's content. */
export type ByteSource =
  | Uint8Array
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>

/** A file input passed to {@link importUnixfs}. */
export interface FileCandidate {
  /** Optional slash-separated path (e.g. `docs/readme.md`). */
  path?: string | undefined
  /**
   * File bytes as a `Uint8Array`, sync iterable, async iterable, or Web
   * `ReadableStream`.
   *
   * A direct `Uint8Array` must remain unchanged until the candidate's
   * {@link ImportResult} is yielded, because up to `fileImportConcurrency`
   * files chunk and hash concurrently. Chunks yielded from an iterable or
   * stream are copied immediately and may reuse a scratch buffer.
   */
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

/** A single imported raw leaf returned by a custom {@link LeafImporter}. */
export interface ImportedLeaf {
  /** Leaf CID (typically CIDv1 raw). */
  cid: Cid
  /** Logical byte length of the leaf. */
  size: bigint
  /** Optional raw block bytes (needed only when wrapping a single leaf with `mode` or `mtime`). */
  block?: Uint8Array | undefined
}

/**
 * Custom leaf-chunk importer hook (for example to supply virtual large leaves
 * in tests without allocating gigabytes).
 */
export type LeafImporter = (
  chunks: AsyncIterable<Uint8Array>,
  blockstore: WritableBlockstore,
  options: { signal: AbortSignal; blockWriteConcurrency: number }
) => AsyncIterable<ImportedLeaf>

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
  /** DAG-PB wire field order. Defaults to `'links-first'`. */
  fieldOrder?: 'links-first' | 'data-first' | undefined
  /** Optional abort signal cancelling the import and any active file streams. */
  signal?: AbortSignal | undefined
  /** Optional custom leaf importer hook. */
  leafImporter?: LeafImporter | undefined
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
  fieldOrder: 'links-first' | 'data-first'
  leafImporter: LeafImporter | undefined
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
    fieldOrder: options.fieldOrder ?? 'links-first',
    leafImporter: options.leafImporter,
  }
}

function normalizeMode(
  mode: number | undefined,
  isDir: boolean
): number | undefined {
  if (mode === undefined) return undefined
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
  const segments = path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
  for (const segment of segments) {
    if (segment === '..') {
      throw new UnixFSError(
        'invalid-input',
        'Import path segment cannot be ".."'
      )
    }
    if (segment.includes('\0')) {
      throw new UnixFSError(
        'invalid-input',
        'Import path segment cannot contain NUL bytes'
      )
    }
    if (!segment.isWellFormed()) {
      throw new UnixFSError(
        'invalid-input',
        'Import path segment must be well-formed UTF-16'
      )
    }
  }
  return segments
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  )
}

/**
 * Single per-import cancellation gate backed by one `AbortController`.
 *
 * Avoids `AbortSignal.any` WeakRef allocations and per-chunk `EventTarget`
 * listener churn by multiplexing active waiters through a plain `Set`.
 */
interface AbortGate {
  readonly signal: AbortSignal
  abort(reason?: unknown): void
  awaitOrAbort<T>(promise: Promise<T>): Promise<T>
  onAbort(listener: () => void): () => void
  dispose(): void
}

function createAbortGate(outerSignal?: AbortSignal): AbortGate {
  const controller = new AbortController()
  const signal = controller.signal
  const listeners = new Set<() => void>()

  const fire = (reason?: unknown): void => {
    if (signal.aborted) return
    controller.abort(reason)
    if (listeners.size === 0) return
    const snapshot = [...listeners]
    listeners.clear()
    for (const fn of snapshot) {
      fn()
    }
  }

  let disposeOuter: (() => void) | undefined
  if (outerSignal !== undefined) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason)
    } else {
      const onOuterAbort = (): void => {
        fire(outerSignal.reason)
      }
      outerSignal.addEventListener('abort', onOuterAbort, { once: true })
      disposeOuter = () => {
        outerSignal.removeEventListener('abort', onOuterAbort)
      }
    }
  }

  return {
    signal,
    abort: fire,
    awaitOrAbort<T>(promise: Promise<T>): Promise<T> {
      if (signal.aborted) {
        promise.catch(() => undefined)
        return Promise.reject(signal.reason)
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
          promise.catch(() => undefined)
          reject(signal.reason)
        }
        listeners.add(onAbort)
        promise.then(
          (value) => {
            listeners.delete(onAbort)
            resolve(value)
          },
          (error) => {
            listeners.delete(onAbort)
            reject(error)
          }
        )
      })
    },
    onAbort(listener: () => void): () => void {
      if (signal.aborted) {
        listener()
        return () => undefined
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose(): void {
      disposeOuter?.()
      disposeOuter = undefined
      listeners.clear()
    },
  }
}

function isReadableStream<T>(value: unknown): value is ReadableStream<T> {
  if (value instanceof ReadableStream) {
    return true
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object ReadableStream]' &&
    typeof (value as ReadableStream<T>).getReader === 'function'
  )
}

function safeCloseIterator(
  iterator: Iterator<unknown> | AsyncIterator<unknown>
): Promise<unknown> | undefined {
  try {
    const ret = iterator.return as ((this: unknown) => unknown) | undefined
    if (ret === undefined) return undefined
    const res = ret.call(iterator)
    if (!isThenable(res)) return undefined
    const closing = Promise.resolve(res)
    closing.catch(() => undefined)
    return closing
  } catch {
    return undefined
  }
}

function putBlockMaybeSync(
  blockstore: WritableBlockstore,
  cid: Cid,
  block: Uint8Array,
  gate: AbortGate
): void | Promise<void> {
  gate.signal.throwIfAborted()
  const pending = blockstore.put(cid, block)
  if (!isThenable(pending)) {
    gate.signal.throwIfAborted()
    return
  }
  return gate.awaitOrAbort(Promise.resolve(pending)).then(() => {
    gate.signal.throwIfAborted()
  })
}

async function putBlock(
  blockstore: WritableBlockstore,
  cid: Cid,
  block: Uint8Array,
  gate: AbortGate
): Promise<void> {
  const res = putBlockMaybeSync(blockstore, cid, block, gate)
  if (res !== undefined) await res
}

/**
 * Iterate a sync iterable, Web `ReadableStream`, or async iterable while
 * immediately cancelling on `gate` abort and never blocking error propagation
 * behind a hanging or rejecting cleanup call.
 *
 * Web `ReadableStream` inputs are cancelled via `reader.cancel()` so pending
 * reads settle and the stream lock is released. Generic `AsyncIterable` inputs
 * receive a best-effort `iterator.return()`.
 */
async function* iterateWithAbort<T>(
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
  if (isReadableStream<T>(source)) {
    const reader = source.getReader()
    let closed = false
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      try {
        reader.releaseLock()
      } catch {
        // Lock already released.
      }
    }
    const cancel = (reason?: unknown): void => {
      if (closed) return
      closed = true
      try {
        Promise.resolve(reader.cancel(reason)).catch(() => undefined)
      } catch {
        // Best-effort cleanup on abort or failure.
      } finally {
        release()
      }
    }
    const offAbort = gate.onAbort(() => {
      cancel(signal.reason)
    })
    try {
      for (;;) {
        signal.throwIfAborted()
        const step = await gate.awaitOrAbort(reader.read())
        if (step.done) {
          closed = true
          break
        }
        yield step.value
      }
    } finally {
      offAbort()
      cancel(signal.aborted ? signal.reason : undefined)
      release()
    }
    return
  }
  if (Symbol.asyncIterator in source) {
    const iterator = source[Symbol.asyncIterator]()
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      safeCloseIterator(iterator)
    }
    const offAbort = gate.onAbort(close)
    try {
      for (;;) {
        signal.throwIfAborted()
        const step = await gate.awaitOrAbort(iterator.next())
        if (step.done) {
          closed = true
          break
        }
        yield step.value
      }
    } finally {
      offAbort()
      close()
    }
  } else if (Symbol.iterator in source) {
    for (const item of source) {
      signal.throwIfAborted()
      yield item
    }
  } else {
    throw new UnixFSError(
      'invalid-input',
      'Expected an iterable, AsyncIterable, or ReadableStream'
    )
  }
}

/**
 * Synchronously slice a `Uint8Array` into freshly owned `chunkSize` chunks
 * (or one empty `Uint8Array(0)` chunk for a 0-byte input).
 */
function* chunkUint8ArraySync(
  source: Uint8Array,
  chunkSize: number,
  signal: AbortSignal
): Generator<Uint8Array> {
  const bytes = toLocalUint8Array(source)
  signal.throwIfAborted()
  if (bytes.length === 0) {
    yield new Uint8Array(0)
    return
  }
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    signal.throwIfAborted()
    const end = Math.min(offset + chunkSize, bytes.length)
    // `new Uint8Array(subarray)` always copies, unlike Node's `Buffer.slice()`.
    yield new Uint8Array(bytes.subarray(offset, end))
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
    yield* chunkUint8ArraySync(source, chunkSize, signal)
    return
  }

  let single: Uint8Array | undefined
  let buffer: Uint8Array | undefined
  let filled = 0
  let emitted = false

  const emitIncoming = function* (incoming: unknown): Generator<Uint8Array> {
    if (!isUint8Array(incoming)) {
      throw new UnixFSError(
        'invalid-input',
        'File content chunks must be Uint8Array instances'
      )
    }
    const raw = toLocalUint8Array(incoming)
    let pos = 0
    while (pos < raw.length) {
      signal.throwIfAborted()
      const remaining = raw.length - pos
      if (single === undefined && filled === 0 && remaining >= chunkSize) {
        yield new Uint8Array(raw.subarray(pos, pos + chunkSize))
        emitted = true
        pos += chunkSize
        continue
      }
      if (single === undefined && filled === 0) {
        // Hold a single short chunk without allocating a full `chunkSize` slab.
        single = new Uint8Array(raw.subarray(pos))
        return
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

  for await (const part of iterateWithAbort(source, gate)) {
    signal.throwIfAborted()
    yield* emitIncoming(part)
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
 * Map `source` through `run` with up to `concurrency` tasks in flight,
 * yielding results in submission order.
 *
 * Sync iterables are pulled directly without wrapping in an async generator;
 * synchronous `run` results bypass queue and `Promise` allocation whenever no
 * earlier task is pending. Async sources pull at most one item ahead and yield
 * a ready head immediately without blocking on a slow upstream iterator.
 */
async function* mapOrdered<TIn, TOut>(
  source: Iterable<TIn> | AsyncIterable<TIn> | ReadableStream<TIn>,
  concurrency: number,
  gate: AbortGate,
  run: (item: TIn, index: number) => TOut | Promise<TOut>,
  sourceIsAbortSafe = false
): AsyncGenerator<TOut> {
  interface QueueEntry {
    promise: Promise<TOut>
    settled: boolean
    value?: TOut
  }

  const signal = gate.signal
  const queue: QueueEntry[] = []
  let failed = false
  let firstError: { value: unknown } | undefined
  let finishedNormally = false
  let index = 0

  const recordFailure = (error: unknown): void => {
    if (!failed) {
      failed = true
      firstError = { value: error }
      gate.abort(error)
    }
  }

  const rethrowIfFailed = (): void => {
    if (firstError !== undefined) throw firstError.value
  }

  const enqueue = (result: TOut | Promise<TOut>): void => {
    if (!isThenable<TOut>(result)) {
      queue.push({
        promise: Promise.resolve(result),
        settled: true,
        value: result,
      })
      return
    }
    const promise = Promise.resolve(result)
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

  const isAsync =
    source != null &&
    typeof source === 'object' &&
    (isReadableStream(source) || Symbol.asyncIterator in source)

  if (!isAsync) {
    if (
      source == null ||
      typeof source !== 'object' ||
      !(Symbol.iterator in source)
    ) {
      throw new UnixFSError(
        'invalid-input',
        'Expected an iterable, AsyncIterable, or ReadableStream'
      )
    }
    const syncIter = source[Symbol.iterator]()
    let sourceDone = false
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

        if (!sourceDone && queue.length < concurrency) {
          const step = syncIter.next()
          if (step.done) {
            sourceDone = true
            continue
          }
          const res = run(step.value, index++)
          if (queue.length === 0 && !isThenable<TOut>(res)) {
            rethrowIfFailed()
            signal.throwIfAborted()
            yield res
            continue
          }
          enqueue(res)
          continue
        }

        const head = queue.shift() as QueueEntry
        const value = await gate.awaitOrAbort(head.promise)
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
        if (!failed) {
          gate.abort(new UnixFSError('aborted', 'UnixFS import cancelled'))
        }
        for (const entry of queue) {
          entry.promise.catch(() => undefined)
        }
        queue.length = 0
        if (!sourceDone) {
          safeCloseIterator(syncIter)
        }
      }
    }
    return
  }

  const asyncSource = sourceIsAbortSafe
    ? (source as AsyncIterable<TIn>)
    : iterateWithAbort(source, gate)
  const iterator = asyncSource[Symbol.asyncIterator]()
  let sourceDone = false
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
      enqueue(run(step.value, index++))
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
        const step = await gate.awaitOrAbort(startPull())
        rethrowIfFailed()
        consumeStep(step)
        continue
      }

      if (sourceDone || queue.length >= concurrency) {
        const head = queue.shift() as QueueEntry
        const value = await gate.awaitOrAbort(head.promise)
        rethrowIfFailed()
        signal.throwIfAborted()
        yield value
        continue
      }

      const head = queue[0] as QueueEntry
      const pull = startPull()
      const winner = await gate.awaitOrAbort(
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
      if (!failed) {
        gate.abort(new UnixFSError('aborted', 'UnixFS import cancelled'))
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
        const closing = safeCloseIterator(iterator)
        if (closing !== undefined && !wasAborted && !failed) {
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

function importSingleChunkFile(
  source: Uint8Array,
  normalizedPath: string,
  mode: number | undefined,
  mtime: UnixFSTime | undefined,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  gate: AbortGate
): ImportResult | Promise<ImportResult> {
  gate.signal.throwIfAborted()
  const raw = toLocalUint8Array(source)
  if (mode !== undefined || mtime !== undefined) {
    const unixfs: UnixFSData = {
      type: 'file',
      data: raw.length > 0 ? raw : undefined,
      fileSize: BigInt(raw.length),
      blockSizes: [],
    }
    const normalizedMode = normalizeMode(mode, false)
    if (normalizedMode !== undefined) unixfs.mode = normalizedMode
    if (mtime !== undefined) unixfs.mtime = mtime
    const block = encodeDagPb(
      { data: encodeUnixfs(unixfs), links: [] },
      { fieldOrder: options.fieldOrder, sortLinks: false }
    )
    const cidOrPromise = hashBlockMaybeSync(block, DAG_PB_CODEC)
    const finish = (cid: Cid): ImportResult | Promise<ImportResult> => {
      const putRes = putBlockMaybeSync(blockstore, cid, block, gate)
      const res: ImportResult = {
        cid,
        path: normalizedPath,
        unixfs,
        size: BigInt(block.length),
      }
      return putRes === undefined ? res : putRes.then(() => res)
    }
    return isThenable<Cid>(cidOrPromise)
      ? cidOrPromise.then(finish)
      : finish(cidOrPromise)
  }

  const leafBytes = raw.length === 0 ? new Uint8Array(0) : new Uint8Array(raw)
  const cidOrPromise = hashBlockMaybeSync(leafBytes, RAW_CODEC)
  const finish = (cid: Cid): ImportResult | Promise<ImportResult> => {
    const putRes = putBlockMaybeSync(blockstore, cid, leafBytes, gate)
    const res: ImportResult = {
      cid,
      path: normalizedPath,
      size: BigInt(leafBytes.length),
    }
    return putRes === undefined ? res : putRes.then(() => res)
  }
  return isThenable<Cid>(cidOrPromise)
    ? cidOrPromise.then(finish)
    : finish(cidOrPromise)
}

function importFileNodeMaybeSync(
  candidate: FileCandidate,
  normalizedPath: string,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  gate: AbortGate
): ImportResult | Promise<ImportResult> {
  if (
    options.leafImporter === undefined &&
    isUint8Array(candidate.content) &&
    candidate.content.length <= options.chunkSize
  ) {
    return importSingleChunkFile(
      candidate.content,
      normalizedPath,
      candidate.mode,
      candidate.mtime,
      blockstore,
      options,
      gate
    )
  }
  return importFileNodeSlow(
    candidate,
    normalizedPath,
    blockstore,
    options,
    gate
  )
}

async function importFileNodeSlow(
  candidate: FileCandidate,
  normalizedPath: string,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  gate: AbortGate
): Promise<ImportResult> {
  const signal = gate.signal
  const hasMetadata =
    candidate.mode !== undefined || candidate.mtime !== undefined
  const customLeafImporter = options.leafImporter
  const chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array> =
    customLeafImporter === undefined && isUint8Array(candidate.content)
      ? chunkUint8ArraySync(candidate.content, options.chunkSize, signal)
      : chunkBytes(candidate.content, options.chunkSize, gate)
  const asyncChunks =
    Symbol.asyncIterator in chunks
      ? (chunks as AsyncGenerator<Uint8Array>)
      : undefined
  try {
    const deferFirstPut = customLeafImporter === undefined && hasMetadata
    const leafStream: AsyncIterable<ImportedLeaf> =
      customLeafImporter === undefined
        ? mapOrdered(
            chunks,
            options.blockWriteConcurrency,
            gate,
            (chunk, idx): ImportedLeaf | Promise<ImportedLeaf> => {
              signal.throwIfAborted()
              const defer = deferFirstPut && idx === 0
              const cidOrPromise = hashBlockMaybeSync(chunk, RAW_CODEC)
              const finish = (
                cid: Cid
              ): ImportedLeaf | Promise<ImportedLeaf> => {
                const leaf: ImportedLeaf = {
                  cid,
                  size: BigInt(chunk.length),
                  block: chunk,
                }
                if (defer) return leaf
                const putRes = putBlockMaybeSync(blockstore, cid, chunk, gate)
                return putRes === undefined ? leaf : putRes.then(() => leaf)
              }
              return isThenable<Cid>(cidOrPromise)
                ? cidOrPromise.then(finish)
                : finish(cidOrPromise)
            },
            true
          )
        : iterateWithAbort(
            customLeafImporter(
              chunks as AsyncIterable<Uint8Array>,
              blockstore,
              {
                signal,
                blockWriteConcurrency: options.blockWriteConcurrency,
              }
            ),
            gate
          )

    const maxChildren = options.maxChildrenPerNode
    const mode = normalizeMode(candidate.mode, false)
    const mtime = candidate.mtime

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

      const data = encodeUnixfs(unixfs)
      const block = encodeDagPb(
        { data, links },
        { fieldOrder: options.fieldOrder, sortLinks: false }
      )
      const cid = await hashBlockMaybeSync(block, DAG_PB_CODEC)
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

    const pushAtLevel = async (
      level: number,
      ref: DagNodeRef
    ): Promise<void> => {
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
          firstLeaf = {
            cid: leaf.cid,
            fileSize: leaf.size,
            dagSize: leaf.size,
            block: leaf.block,
          }
          continue
        }
        if (leafCount === 2 && firstLeaf !== undefined) {
          if (deferFirstPut && firstLeaf.block !== undefined) {
            await putBlock(blockstore, firstLeaf.cid, firstLeaf.block, gate)
          }
          firstLeaf.block = undefined
          await pushAtLevel(0, firstLeaf)
          firstLeaf = undefined
        }
        await pushAtLevel(0, {
          cid: leaf.cid,
          fileSize: leaf.size,
          dagSize: leaf.size,
        })
      } catch (error) {
        gate.abort(error)
        throw error
      }
    }

    if (leafCount === 0) {
      throw new UnixFSError(
        'invalid-input',
        'leafImporter must yield at least one leaf'
      )
    }

    if (leafCount === 1 && firstLeaf !== undefined) {
      if (hasMetadata) {
        // Single leaf with metadata must be wrapped in a UnixFS file dag-pb node.
        let inlineData: Uint8Array
        if (firstLeaf.block === undefined) {
          if (firstLeaf.fileSize > 0n) {
            throw new UnixFSError(
              'invalid-input',
              'A custom leafImporter must provide block bytes for a single-leaf file with mode or mtime'
            )
          }
          inlineData = new Uint8Array(0)
        } else {
          if (BigInt(firstLeaf.block.length) !== firstLeaf.fileSize) {
            throw new UnixFSError(
              'invalid-input',
              'Custom leafImporter block length does not match leaf size'
            )
          }
          inlineData = firstLeaf.block
        }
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
          { fieldOrder: options.fieldOrder, sortLinks: false }
        )
        const cid = await hashBlockMaybeSync(block, DAG_PB_CODEC)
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
      const hasHigher = levels
        .slice(level + 1)
        .some((upper) => upper.length > 0)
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
  } finally {
    if (asyncChunks !== undefined) {
      safeCloseIterator(asyncChunks)
    }
  }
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

function insertDirectory(
  root: TreeDir,
  segments: readonly string[],
  mode: number | undefined,
  mtime: UnixFSTime | undefined
): void {
  let current = root
  let path = ''
  for (let i = 0; i < segments.length; i++) {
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
        `Cannot create directory at "${path}": a file already exists there`
      )
    }
  }
  if (mode !== undefined) current.mode = mode
  if (mtime !== undefined) current.mtime = mtime
}

function insertFile(
  root: TreeDir,
  segments: readonly string[],
  result: ImportResult
): void {
  let current = root
  let path = ''
  for (let i = 0; i < segments.length - 1; i++) {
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
  const leafName = segments[segments.length - 1] as string
  const leafPath = path === '' ? leafName : `${path}/${leafName}`
  const existing = current.children.get(leafName)
  if (existing !== undefined) {
    throw new UnixFSError(
      'path-conflict',
      existing.kind === 'dir'
        ? `Cannot create file at "${leafPath}": a directory already exists there`
        : `Duplicate file path "${leafPath}"`
    )
  }
  current.children.set(leafName, {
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
  options: ResolvedOptions,
  gate: AbortGate
): Promise<{ cid: Cid; unixfs: UnixFSData; size: bigint }> {
  const signal = gate.signal
  const fanout = bucket.fanout
  const links: PBLinkInput[] = []
  let childrenSize = 0n

  for (const [slot, child] of bucket.entries()) {
    signal.throwIfAborted()
    const prefix = hamtPrefix(slot, fanout)
    if (child.kind === 'bucket') {
      const sub = await flushHamtBucket(
        child,
        false,
        undefined,
        undefined,
        blockstore,
        options,
        gate
      )
      links.push({
        hash: sub.cid,
        name: prefix,
        tsize: sub.size,
      })
      childrenSize += sub.size
    } else {
      links.push({
        hash: child.value.cid,
        name: prefix + child.value.name,
        tsize: child.value.size,
      })
      childrenSize += child.value.size
    }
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
    { fieldOrder: options.fieldOrder, sortLinks: false }
  )
  const cid = await hashBlockMaybeSync(block, DAG_PB_CODEC)
  await putBlock(blockstore, cid, block, gate)
  return {
    cid,
    unixfs,
    size: BigInt(block.length) + childrenSize,
  }
}

interface FlushFrame {
  readonly dir: TreeDir
  readonly nameInParent: string | undefined
  readonly childIter: IterableIterator<[string, TreeNode]>
  readonly entries: FlushedChild[]
  childrenSize: bigint
}

async function* flushDirectory(
  rootDir: TreeDir,
  blockstore: WritableBlockstore,
  options: ResolvedOptions,
  gate: AbortGate
): AsyncGenerator<ImportResult> {
  const signal = gate.signal
  const stack: FlushFrame[] = [
    {
      dir: rootDir,
      nameInParent: undefined,
      childIter: rootDir.children.entries(),
      entries: [],
      childrenSize: 0n,
    },
  ]

  while (stack.length > 0) {
    signal.throwIfAborted()
    const frame = stack[stack.length - 1] as FlushFrame
    const next = frame.childIter.next()
    if (!next.done) {
      const [name, child] = next.value
      if (child.kind === 'dir') {
        stack.push({
          dir: child,
          nameInParent: name,
          childIter: child.children.entries(),
          entries: [],
          childrenSize: 0n,
        })
      } else {
        frame.entries.push({ name, cid: child.cid, size: child.size })
        frame.childrenSize += child.size
      }
      continue
    }

    stack.pop()
    const { dir, entries, childrenSize } = frame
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
        options,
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
        { fieldOrder: options.fieldOrder, sortLinks: true }
      )
      const cid = await hashBlockMaybeSync(flatBlock, DAG_PB_CODEC)
      await putBlock(blockstore, cid, flatBlock, gate)
      result = {
        cid,
        path: dir.path,
        unixfs: flatUnixfs,
        size: BigInt(flatBlock.length) + childrenSize,
      }
    }

    signal.throwIfAborted()
    if (stack.length > 0 && frame.nameInParent !== undefined) {
      const parent = stack[stack.length - 1] as FlushFrame
      parent.entries.push({
        name: frame.nameInParent,
        cid: result.cid,
        size: result.size,
      })
      parent.childrenSize += result.size
    }
    yield result
  }
}

/**
 * Import files and directories into a UnixFS DAG using the IPIP-499
 * `unixfs-v1-2025` profile, persisting every block to `blockstore` and
 * yielding each imported file followed by directories bottom-up (root last).
 *
 * Candidate objects are snapshotted when read, while direct `Uint8Array`
 * buffers passed as `content` must stay unchanged until their entry is
 * yielded.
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
  const gate = createAbortGate(options.signal)
  const signal = gate.signal

  const candidates:
    | Iterable<ImportCandidate>
    | AsyncIterable<ImportCandidate>
    | ReadableStream<ImportCandidate> =
    isReadableStream<ImportCandidate>(source) ||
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

  const runCandidate = (
    candidate: ImportCandidate
  ): PreparedTask | Promise<PreparedTask> => {
    signal.throwIfAborted()
    const mode = candidate.mode
    if (mode !== undefined) {
      if (!Number.isInteger(mode) || mode < 0 || mode > MAX_UINT32) {
        throw new RangeError('UnixFS mode must be an unsigned 32-bit integer')
      }
    }
    const mtime: UnixFSTime | undefined =
      candidate.mtime === undefined
        ? undefined
        : candidate.mtime.nsecs === undefined
          ? { secs: candidate.mtime.secs }
          : { secs: candidate.mtime.secs, nsecs: candidate.mtime.nsecs }
    if (mtime !== undefined) {
      unixfsEncodedLength({ type: 'directory', mtime })
    }
    totalCandidates++
    const segments = splitPath(candidate.path)
    const content = candidate.content
    if (content !== undefined) {
      if (segments.length === 0) unnamedCount++
      const normalizedPath = segments.join('/')
      const snapshot: FileCandidate = {
        path: normalizedPath,
        content,
        mode,
        mtime,
      }
      const resOrPromise = importFileNodeMaybeSync(
        snapshot,
        normalizedPath,
        blockstore,
        resolved,
        gate
      )
      return isThenable<ImportResult>(resOrPromise)
        ? resOrPromise.then((result) => ({ kind: 'file', segments, result }))
        : { kind: 'file', segments, result: resOrPromise }
    }
    if (candidate.path === undefined) {
      throw new UnixFSError(
        'invalid-input',
        'Import candidate must have content or path'
      )
    }
    return { kind: 'dir', segments, mode, mtime }
  }

  let completed = false
  try {
    for await (const item of mapOrdered(
      candidates,
      resolved.fileImportConcurrency,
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
        gate.abort(error)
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
    gate.abort(error)
    throw error
  } finally {
    if (!completed) {
      gate.abort(new UnixFSError('aborted', 'UnixFS import cancelled'))
    }
    gate.dispose()
  }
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
export async function importFile(
  candidate: FileCandidate,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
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
 * Import a raw byte buffer or stream as a single unnamed file.
 *
 * @param content - File bytes.
 * @param blockstore - Target blockstore.
 * @param options - Importer options.
 */
export function importBytes(
  content: ByteSource,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
): Promise<ImportResult> {
  return importFile({ content }, blockstore, options)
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
export async function importDirectory(
  candidate: DirectoryCandidate,
  blockstore: WritableBlockstore,
  options: ImportOptions = {}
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
