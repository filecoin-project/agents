import { open } from 'node:fs/promises'
import {
  ENVELOPE_PROBE_BYTES,
  isEnvelope,
} from '@filecoin-project/encryption/envelope'
import {
  type Block,
  type Cid,
  IDENTITY_CODE,
  parseCid,
  RAW_CODEC,
  sameCid,
} from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { ErrorCodes } from '../errors.ts'
import {
  checkCarResponse,
  type DecryptRoot,
  DFS_CAR_ACCEPT,
  type DownloadDagResult,
  decodeNode,
  invalid,
  keyOf,
  readCar,
  unsafe,
} from './dag-car.ts'
import { readFully } from './files.ts'
import { type FetchContentOptions, fetchContent } from './get.ts'
import { assertBlock, describe } from './pack.ts'
import type { Fetch } from './types.ts'

/**
 * A CAR stream yielded a block other than the one the prefix walk expects
 * next. Callers reading `/public/{pieceCid}` catch this to fall back to a
 * disk-indexed pass that reads blocks in any order.
 */
export class OutOfOrder extends CliError {
  constructor(message: string) {
    // `name` stays `CliError`, which clipact checks.
    super({ code: ErrorCodes.verificationFailed, message })
  }
}

/**
 * A stored piece's root is not an encrypted upload, so
 * {@link decryptPieceCar} leaves the CAR as it is.
 */
export class PlainRoot extends Error {
  override name = 'PlainRoot'
}

/** Options for {@link decryptPieceCar}. */
export type DecryptPieceCarOptions = {
  /** A CAR on disk whose bytes were checked, such as against a PieceCID. */
  car: string
  /**
   * Where the first section of each block of `car` is: by CIDv1 string, as
   * {@link carBlockKey}.
   */
  blocks: ReadonlyMap<string, { offset: number; length: number }>
  /** Whether the CAR ends at the end of a section. */
  complete: boolean
  root: Cid
  decrypt: DecryptRoot
  /** URL the CAR came from, for the result. */
  url: string
  signal?: AbortSignal | undefined
}

/** Options for {@link readPieceCarPrefix}. */
export type ReadPieceCarPrefixOptions<T> = {
  /** A CAR on disk whose bytes were checked against its PieceCID. */
  car: string
  /** Where the first section of each block of `car` is, by {@link carBlockKey}. */
  blocks: ReadonlyMap<string, { offset: number; length: number }>
  /** Whether the CAR ends at the end of a section. */
  complete: boolean
  root: Cid
  /** Error when the root is not a single file (such as a folder or symlink). */
  notFile?: (() => Error) | undefined
  /** Consume verified bytes of the root file (such as the FEE header and chunk 0). */
  read(envelope: ReadableStream<Uint8Array>): Promise<T>
  signal?: AbortSignal | undefined
}

/** Options for {@link readRootFilePrefix}. */
export type ReadRootPrefixOptions<T> = {
  /** Provider `/ipfs/{rootCid}`, filecoin-api `/get/{rootCid}`, or `/public/{pieceCid}` URL. */
  url: string
  /** Expected root CID of the outer CAR. */
  rootCid: string
  /**
   * Require a depth-first CAR `Content-Type` header (`true` for `/ipfs` and
   * `/get`, `false` for `/public`).
   */
  requireCarType?: boolean | undefined
  notFound?: FetchContentOptions['notFound']
  /** Error when the root is not a single file (such as a folder or symlink). */
  notFile?: (() => Error) | undefined
  /**
   * Consume verified bytes of the root file until enough have arrived (such
   * as the FEE header and first chunk), cancel `envelope`, and return `T`.
   */
  read(envelope: ReadableStream<Uint8Array>): Promise<T>
  fetch?: Fetch | undefined
  signal?: AbortSignal | undefined
}

/** The key of a block in {@link DecryptPieceCarOptions.blocks}. */
export function carBlockKey(cid: Cid): string {
  return keyOf(cid)
}

/** Concatenate `chunks` of total byte length `total` into one `Uint8Array`. */
function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0] as Uint8Array
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/**
 * Pull-based walker for a single-file UnixFS DAG (raw leaves and UnixFS file
 * nodes only). Returns verified file chunks in order, rejecting folders,
 * symlinks, size mismatches, and invalid blocks.
 *
 * @see https://specs.ipfs.tech/unixfs/
 */
function rootFileStepper(options: {
  root: Cid
  readBlock: (cid: Cid) => Promise<Uint8Array>
  notFile?: (() => Error) | undefined
  signal?: AbortSignal | undefined
}): () => Promise<Uint8Array | undefined> {
  const stack: Cid[] = [options.root]
  let started = false
  let expected = 0
  let written = 0

  return async () => {
    while (stack.length > 0) {
      options.signal?.throwIfAborted()
      const cid = stack.pop() as Cid
      const bytes =
        cid.multihash.code === IDENTITY_CODE
          ? cid.multihash.digest
          : await options.readBlock(cid)
      if (cid.code === RAW_CODEC) {
        if (!started) {
          started = true
          expected = bytes.length
        }
        written += bytes.length
        if (written > expected) {
          throw invalid('The root file is larger than its UnixFS size.')
        }
        if (bytes.length > 0) return bytes
        continue
      }
      const node = decodeNode(cid, bytes)
      if (node.kind !== 'file') {
        if (!started) {
          if (options.notFile) throw options.notFile()
          if (node.kind === 'symlink') {
            throw unsafe(`Refusing to write the symlink ${describe(cid)}.`)
          }
          throw invalid(
            'The encrypted upload is a folder, not one encrypted file.'
          )
        }
        throw invalid(`File chunk ${describe(cid)} is a ${node.kind}.`)
      }
      if (!started) {
        started = true
        expected = node.size
      }
      for (let i = node.links.length - 1; i >= 0; i--) {
        const link = node.links[i]
        if (link) stack.push(link.cid)
      }
      if (node.data.length > 0) {
        written += node.data.length
        if (written > expected) {
          throw invalid('The root file is larger than its UnixFS size.')
        }
        return node.data
      }
    }
    if (written !== expected) {
      throw invalid(
        `The root file has ${written} bytes, but its UnixFS size is ${expected}.`
      )
    }
    return undefined
  }
}

/**
 * Expose a pull-based chunk source as a zero-buffering `ReadableStream` for
 * `consume`, preserving error priority: an abort on `signal` wins, then any
 * error thrown while pulling blocks, then the consumer's own error.
 */
async function consumeRootFileStream<T>(options: {
  next: () => Promise<Uint8Array | undefined>
  consume: (envelope: ReadableStream<Uint8Array>) => Promise<T>
  onCancel?: (() => void) | undefined
  signal?: AbortSignal | undefined
}): Promise<T> {
  let walkError: unknown
  const envelope = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await options.next()
          if (chunk === undefined) controller.close()
          else controller.enqueue(chunk)
        } catch (error) {
          walkError = error
          controller.error(error)
        }
      },
      ...(options.onCancel
        ? {
            cancel() {
              options.onCancel?.()
            },
          }
        : {}),
    },
    { highWaterMark: 0 }
  )

  try {
    return await options.consume(envelope)
  } catch (error) {
    options.signal?.throwIfAborted()
    if (walkError !== undefined) throw walkError
    throw error
  }
}

/**
 * Probe up to {@link ENVELOPE_PROBE_BYTES} from `nextChunk` to check whether
 * the root file starts with an FEE envelope, throwing {@link PlainRoot} when
 * it does not or when the root is not a valid single-file UnixFS DAG.
 */
async function probeEnvelope(
  nextChunk: () => Promise<Uint8Array | undefined>
): Promise<{ head: Uint8Array; done: boolean }> {
  const chunks: Uint8Array[] = []
  let held = 0
  let done = false
  try {
    while (held < ENVELOPE_PROBE_BYTES) {
      const chunk = await nextChunk()
      if (chunk === undefined) {
        done = true
        break
      }
      chunks.push(chunk)
      held += chunk.length
    }
  } catch (error) {
    if (
      error instanceof CliError &&
      (error.code === ErrorCodes.verificationFailed ||
        error.code === ErrorCodes.unsafePath)
    ) {
      throw new PlainRoot('The root is not an encrypted upload.', {
        cause: error,
      })
    }
    throw error
  }
  const head = concatBytes(chunks, held)
  if (!(await isEnvelope(head))) {
    throw new PlainRoot('The root is not an encrypted upload.')
  }
  return { head, done }
}

/**
 * Open a single-file root DAG from an indexed CAR on disk as a pull-based
 * stream and pass it to `consume`. When `detect` is true, probes up to
 * {@link ENVELOPE_PROBE_BYTES} first and throws {@link PlainRoot} when the root
 * is not an FEE envelope.
 */
async function withCarRootFile<T>(
  options: {
    car: string
    blocks: ReadonlyMap<string, { offset: number; length: number }>
    complete: boolean
    root: Cid
    detect: boolean
    notFile?: (() => Error) | undefined
    signal?: AbortSignal | undefined
  },
  consume: (envelope: ReadableStream<Uint8Array>) => Promise<T>
): Promise<T> {
  const { signal } = options
  const handle = await open(options.car, 'r')
  try {
    const nextChunk = rootFileStepper({
      root: options.root,
      notFile: options.notFile,
      signal,
      readBlock: async (cid) => {
        const at = options.blocks.get(keyOf(cid))
        if (!at) throw invalid(`The CAR has no block ${describe(cid)}.`)
        const bytes = await readFully(handle, at.offset, at.length)
        if (!bytes) {
          throw invalid(`The CAR ends inside block ${describe(cid)}.`)
        }
        await assertBlock(cid, bytes)
        return bytes
      },
    })

    const probed = options.detect ? await probeEnvelope(nextChunk) : undefined
    let head: Uint8Array | undefined =
      probed && probed.head.length > 0 ? probed.head : undefined
    const probeDone = probed?.done ?? false

    return await consumeRootFileStream({
      next: async () => {
        if (head !== undefined) {
          const first = head
          head = undefined
          return first
        }
        const chunk = probeDone ? undefined : await nextChunk()
        if (chunk === undefined && !options.complete) {
          throw invalid('The CAR ends inside a section.')
        }
        return chunk
      },
      consume,
      signal,
    })
  } finally {
    await handle.close()
  }
}

/**
 * Decrypt the encrypted upload a stored CAR holds. The CAR may list its
 * blocks in any order: the walk reads each block it needs next from `car`
 * and checks it against its CID. With `detect`, any root that is not one
 * envelope file throws {@link PlainRoot} before anything is written, even one
 * the walk cannot read, such as a DAG-CBOR root. Once the envelope is found,
 * and always with `strict`, a failure is reported as it is.
 */
export async function decryptPieceCar(
  options: DecryptPieceCarOptions
): Promise<DownloadDagResult> {
  return await withCarRootFile(
    {
      car: options.car,
      blocks: options.blocks,
      complete: options.complete,
      root: options.root,
      detect: options.decrypt.mode === 'detect',
      signal: options.signal,
    },
    async (envelope) => {
      const staged = await options.decrypt.open(envelope)
      try {
        return {
          ...(await staged.publish()),
          url: options.url,
          encrypted: true,
        }
      } catch (error) {
        await staged.discard()
        throw error
      }
    }
  )
}

/**
 * Read and verify the leading bytes of a single-file root DAG from an indexed
 * CAR on disk. Used by `filecoin share` for bare PieceCIDs and non-DFS
 * `/public` CARs after the full piece matched its PieceCID.
 */
export async function readPieceCarPrefix<T>(
  options: ReadPieceCarPrefixOptions<T>
): Promise<T> {
  return await withCarRootFile(
    {
      car: options.car,
      blocks: options.blocks,
      complete: options.complete,
      root: options.root,
      detect: false,
      notFile: options.notFile,
      signal: options.signal,
    },
    options.read
  )
}

/**
 * Fetch and verify only the leading blocks of a single-file root DAG from a
 * depth-first CAR stream, stopping the HTTP transfer as soon as `read`
 * cancels `envelope` or resolves. Every block pushed to `read` is checked
 * against `rootCid` and its verified links, so a dishonest gateway cannot swap
 * in another upload's header. Throws {@link OutOfOrder} if the CAR stream does
 * not arrive in depth-first order.
 */
export async function readRootFilePrefix<T>(
  options: ReadRootPrefixOptions<T>
): Promise<{ value: T; url: string }> {
  const root = parseCid(options.rootCid)
  const stop = new AbortController()
  const response = await fetchContent(options.url, {
    ...(options.requireCarType ? { accept: DFS_CAR_ACCEPT } : {}),
    notFound: options.notFound,
    fetch: options.fetch,
    signal: options.signal
      ? AbortSignal.any([options.signal, stop.signal])
      : stop.signal,
  })
  const url = response.url || options.url
  try {
    const reuse = options.requireCarType
      ? await checkCarResponse(response, url)
      : true
    const car = await readCar(response.body as AsyncIterable<Uint8Array>, url)
    if (!options.requireCarType && (!car.root || car.roots !== 1)) {
      throw invalid(
        `${url} is not a CAR with one root, so it holds no encrypted upload.`
      )
    }
    if (car.root && !sameCid(root, car.root)) {
      throw invalid(
        `CAR root is ${describe(car.root)}, expected ${describe(root)}.`
      )
    }
    let peeked: Block | undefined
    const seen = reuse ? new Map<string, Uint8Array>() : undefined
    const nextChunk = rootFileStepper({
      root,
      notFile: options.notFile,
      signal: options.signal,
      readBlock: async (cid) => {
        const key = seen ? keyOf(cid) : ''
        let block = peeked
        peeked = undefined
        if (!block) block = await car.next()
        while (block && !sameCid(block.cid, cid)) {
          const cached = seen?.get(key)
          if (cached) {
            peeked = block
            return cached
          }
          if (block.cid.multihash.code === IDENTITY_CODE) {
            block = await car.next()
            continue
          }
          throw new OutOfOrder(
            `Expected block ${describe(cid)}, got ${describe(block.cid)}.`
          )
        }
        if (!block) {
          const cached = seen?.get(key)
          if (cached) return cached
          throw invalid(`The CAR ended before block ${describe(cid)}.`)
        }
        await assertBlock(cid, block.bytes)
        if (seen && !seen.has(key)) seen.set(key, block.bytes)
        return block.bytes
      },
    })

    const value = await consumeRootFileStream({
      next: nextChunk,
      consume: options.read,
      onCancel: () => stop.abort(),
      signal: options.signal,
    })
    options.signal?.throwIfAborted()
    return { value, url }
  } finally {
    stop.abort()
  }
}
