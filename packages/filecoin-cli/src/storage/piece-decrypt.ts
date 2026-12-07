import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CarIndexer } from '@filecoin-project/car'
import { type Cid, sameCid, toCidV1 } from '@filecoin-project/unixfs'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError } from 'clipact'
import { CID } from 'multiformats/cid'
import { ErrorCodes, notFound } from '../errors.ts'
import {
  carBlockKey,
  type DecryptRoot,
  type DownloadDagResult,
  decryptCarStream,
  decryptPieceCar,
  OutOfOrder,
  PlainRoot,
  readCar,
} from './dag.ts'
import { publishStaged, writeAll } from './files.ts'
import { fetchContent } from './get.ts'
import { describe } from './pack.ts'

/** Options for {@link getPiece}. */
export type GetPieceOptions = {
  /** Curio `/public/{pieceCid}`, or a filecoin-api `/get/{pieceCid}` URL. */
  url: string
  pieceCid: string
  /**
   * Where the piece goes when it is kept as stored. Copies are staged
   * beside it, or in the working directory when it is left out, as it may
   * be with `require`, which never keeps the piece.
   */
  output?: string | undefined
  /** Replace an existing file at `output`. */
  overwrite: boolean
  /** The IPFS root CID local state records for the piece, if any. */
  rootCid?: string | undefined
  /**
   * Directory for temporary piece copies when `output` is omitted (such as
   * `filecoin share`). Defaults to the directory beside `output`, or the
   * current working directory.
   */
  stagingDir?: string | undefined
  /**
   * Skip streaming DFS decryption and download straight to disk (used when a
   * prefix walk already hit `OutOfOrder`).
   */
  diskFirst?: boolean | undefined
  /** Decrypt a piece that holds an encrypted upload. */
  decrypt?: DecryptRoot | undefined
  /** Error when the root is a folder instead of one file (with `mode: 'require'`). */
  notFile?: (() => Error) | undefined
  notFound?: () => CliError
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

/** Result of {@link getPiece}. */
export type GetPieceResult =
  | { decrypted: DownloadDagResult; rootCid: string }
  | { output: string; size: number; url: string }

/** Where each block of a CAR on disk is, by {@link carBlockKey}. */
type BlockIndex = Map<string, { offset: number; length: number }>

/** A section of a CAR on disk whose CID an earlier section already has. */
type Repeat = { cid: Cid; offset: number; length: number }

/** A piece copied to disk and checked against its PieceCID. */
type OnDisk = {
  car: string
  size: number
  url: string
  indexer: CarIndexer
  /** The first section of each CID. */
  blocks: BlockIndex
  /** Every later section of a CID, for the walk to check too. */
  repeats: Repeat[]
}

/** Record a section of a CAR on disk in `blocks`, or in `repeats`. */
function indexInto(
  blocks: BlockIndex,
  repeats: Repeat[]
): (entry: Repeat) => void {
  return (entry) => {
    const key = carBlockKey(entry.cid)
    if (blocks.has(key)) repeats.push(entry)
    else blocks.set(key, entry)
  }
}

/** Whether `error` is a `verification_failed` error. */
function isInvalid(error: unknown): boolean {
  return (
    error instanceof CliError && error.code === ErrorCodes.verificationFailed
  )
}

/** A `verification_failed` error. */
function invalid(message: string): CliError {
  return new CliError({ code: ErrorCodes.verificationFailed, message })
}

/** What {@link stream} leaves for {@link getPiece} to finish. */
type Streamed =
  | { decrypted: DownloadDagResult; rootCid: string }
  /** With `detect`, a piece known to hold no encrypted upload. */
  | { keep: OnDisk }
  /**
   * A piece to decrypt, or with `detect` to check, from a copy on disk: the
   * copy made while streaming, or none when it must be downloaded again.
   * `encrypted` says the walk already found the envelope.
   */
  | { copy: OnDisk | undefined; encrypted: boolean }

/** Check a CAR's root against the root local state records, if any. */
function checkRoot(root: Cid, expected: string | undefined): void {
  if (expected && !sameCid(root, CID.parse(expected))) {
    throw invalid(`The CAR root is ${describe(root)}, expected ${expected}.`)
  }
}

/** Creates the staging directory the first time a copy needs it. */
type Stage = () => Promise<string>

/**
 * Download a piece and check it against its PieceCID. Without `decrypt`,
 * the piece is kept as stored at `output`. With `decrypt`, a
 * piece that is a CAR of one encrypted upload is decrypted, and the
 * decrypted output is published only once every byte matched the PieceCID.
 *
 * A CAR in the walk's depth-first order, as `put` stores it, streams
 * straight into the decryption, with no copy on disk. With `detect`, the
 * piece is also copied to disk until the walk finds the envelope, so a
 * piece that holds no encrypted upload, or a CAR in another order, still
 * has its bytes. A CAR in another order is decrypted from that copy, which
 * lists its blocks in any order; when the copy was already dropped, or with
 * `require`, the piece is downloaded again to disk for that. Any other
 * piece is kept as stored at `output`, unless `decrypt.mode` is `require`.
 *
 * Copies are staged in a `.filecoin-partial-XXXXXX` directory in
 * `stagingDir`, or else beside `output`, which is removed whatever happens.
 * It and any missing parent folder are created only once a response has
 * passed its checks, so a failed request leaves nothing behind.
 */
export async function getPiece(
  options: GetPieceOptions
): Promise<GetPieceResult> {
  const dir =
    options.stagingDir === undefined
      ? options.output === undefined
        ? resolve('.')
        : dirname(resolve(options.output))
      : resolve(options.stagingDir)
  let staging: string | undefined
  const stage: Stage = async () => {
    if (staging) return staging
    await mkdir(
      dir,
      options.stagingDir === undefined
        ? { recursive: true }
        : { recursive: true, mode: 0o700 }
    )
    staging = await mkdtemp(join(dir, '.filecoin-partial-'))
    return staging
  }
  try {
    const { decrypt } = options
    // Awaited here, so the copy is published before `finally` removes it.
    if (!decrypt) return await keep(options, await download(options, stage))
    if (options.diskFirst) {
      return await fromDisk(options, decrypt, await download(options, stage))
    }
    const streamed = await stream(options, decrypt, stage)
    if ('decrypted' in streamed) return streamed
    if ('keep' in streamed) return await keep(options, streamed.keep)
    const copy = streamed.copy ?? (await download(options, stage))
    // A root the walk already found to be an envelope is never kept as
    // stored: any failure is reported.
    const mode = streamed.encrypted ? 'require' : decrypt.mode
    return await fromDisk(options, { ...decrypt, mode }, copy)
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}

/** Run `step`, and cancel the response's body if it fails. */
async function cancelOnFailure<T>(
  response: Response,
  step: () => Promise<T>
): Promise<T> {
  try {
    return await step()
  } catch (error) {
    await response.body?.cancel().catch(() => undefined)
    throw error
  }
}

/** The error for a 404 on the piece. */
function pieceNotFound(options: GetPieceOptions): () => CliError {
  return (
    options.notFound ??
    (() => notFound(`No provider serves ${options.pieceCid}.`))
  )
}

/**
 * Download the piece to a new file in the staging directory, check it
 * against the PieceCID, and with `decrypt` index its blocks if it is a CAR.
 */
async function download(
  options: GetPieceOptions,
  stage: Stage
): Promise<OnDisk> {
  const response = await fetchContent(options.url, {
    notFound: pieceNotFound(options),
    fetch: options.fetch,
    signal: options.signal,
  })
  const car = await cancelOnFailure(response, async () =>
    join(await stage(), 'copy')
  )
  const indexer = new CarIndexer()
  const blocks: BlockIndex = new Map()
  const repeats: Repeat[] = []
  const index = indexInto(blocks, repeats)
  const hasher = Piece.hasher()
  let size = 0
  const handle = await cancelOnFailure(response, () => open(car, 'wx'))
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      hasher.write(chunk)
      size += chunk.length
      await writeAll(handle, chunk)
      if (options.decrypt) indexer.push(chunk, index)
    }
  } finally {
    await handle.close()
  }
  const actual = hasher.finalize().toString()
  if (actual !== options.pieceCid) {
    throw invalid(
      `Downloaded bytes hash to ${actual}, expected ${options.pieceCid}.`
    )
  }
  const url = response.url || options.url
  return { car, size, url, indexer, blocks, repeats }
}

/**
 * Stream the piece into the decryption. Returns the decrypted result. With
 * `detect`, when the walk stopped before it found the envelope, returns the
 * copy on disk: to keep, when the root is plain or the CAR has no single
 * root, or else to check from disk. When the walk met a block out of order
 * after the copy stopped, returns no copy: the CAR may hold every block in
 * another order, so the caller downloads it again to decrypt from disk.
 * Any other failure is thrown.
 */
async function stream(
  options: GetPieceOptions,
  decrypt: DecryptRoot,
  stage: Stage
): Promise<Streamed> {
  const stop = new AbortController()
  const response = await fetchContent(options.url, {
    notFound: pieceNotFound(options),
    fetch: options.fetch,
    signal: options.signal
      ? AbortSignal.any([options.signal, stop.signal])
      : stop.signal,
  })
  const url = response.url || options.url
  // With `detect`, a copy on disk until the walk finds the envelope.
  const car =
    decrypt.mode === 'detect'
      ? await cancelOnFailure(response, async () =>
          join(await stage(), 'piece')
        )
      : ''
  let disk = car
    ? await cancelOnFailure(response, () => open(car, 'wx'))
    : undefined
  let copying = disk !== undefined
  // Off once the piece is known to be plain: the copy only needs its bytes.
  let indexing = copying
  const indexer = new CarIndexer()
  const blocks: BlockIndex = new Map()
  const repeats: Repeat[] = []
  const index = indexInto(blocks, repeats)
  const hasher = Piece.hasher()
  let size = 0
  let controller: TransformStreamDefaultController<Uint8Array> | undefined
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (c) => {
      controller = c
    },
  })
  const writer = writable.getWriter()
  let feeding = true
  // Erroring the stream rejects a write in progress, which waits for a read
  // that no longer comes once the walk stopped. An abort would queue behind
  // that write.
  const unfeed = (reason: unknown) => {
    if (!feeding) return
    feeding = false
    try {
      controller?.error(reason)
    } catch {
      // Already closed or errored.
    }
  }
  // Whether an error came from the download, not from the walk.
  let pumpFailed = false
  const pump = (async () => {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      hasher.write(chunk)
      size += chunk.length
      if (disk && copying) {
        await writeAll(disk, chunk)
        if (indexing) indexer.push(chunk, index)
      }
      if (feeding) {
        await writer.write(chunk).catch(() => {
          feeding = false
        })
      }
    }
    if (feeding) await writer.close().catch(() => undefined)
    const actual = hasher.finalize().toString()
    if (actual !== options.pieceCid) {
      throw invalid(
        `Downloaded bytes hash to ${actual}, expected ${options.pieceCid}.`
      )
    }
  })().catch((error: unknown) => {
    pumpFailed = true
    unfeed(error)
    throw error
  })
  // Observed below; a rejection must not go unhandled meanwhile.
  pump.catch(() => undefined)
  let found = false
  const tracked: DecryptRoot = {
    mode: decrypt.mode,
    open: (envelope) => {
      found = true
      copying = false
      return decrypt.open(envelope)
    },
  }
  try {
    const reader = await readCar(readable, url).catch((error: unknown) => {
      // With `detect`, bytes that don't start as a CAR are a plain piece.
      if (decrypt.mode === 'detect' && !pumpFailed && isInvalid(error)) {
        throw new PlainRoot(`${options.pieceCid} is not a CAR.`, {
          cause: error,
        })
      }
      throw error
    })
    if (!reader.root || reader.roots !== 1) {
      const message = `${options.pieceCid} is not a CAR with one root, so it holds no encrypted upload.`
      throw decrypt.mode === 'detect'
        ? new PlainRoot(message)
        : invalid(message)
    }
    const root = reader.root
    checkRoot(root, options.rootCid)
    const decrypted = await decryptCarStream({
      root,
      decrypt: tracked,
      notFile: options.notFile,
      url,
      next: () => reader.next(),
      verify: () => pump,
      stop: () => stop.abort(),
    })
    return { decrypted, rootCid: toCidV1(root).toString() }
  } catch (error) {
    unfeed(error)
    // The download's own failure wins, such as bytes that don't match the
    // PieceCID, unless the walk or the decryption stopped it.
    if (pumpFailed && !stop.signal.aborted) await pump
    if (pumpFailed) throw error
    if (
      decrypt.mode === 'detect' &&
      !found &&
      disk &&
      (error instanceof PlainRoot || error instanceof OutOfOrder)
    ) {
      // Not known to be encrypted: finish the copy, to keep it as stored,
      // or to decrypt it in another order. Any other error is reported
      // without the rest of the download.
      const plain = error instanceof PlainRoot
      if (plain) {
        indexing = false
        blocks.clear()
        repeats.length = 0
      }
      await pump
      await disk.close()
      disk = undefined
      const copy = { car, size, url, indexer, blocks, repeats }
      return plain ? { keep: copy } : { copy, encrypted: false }
    }
    stop.abort()
    await pump.catch(() => undefined)
    // Only a block out of order may still be a whole CAR in another order.
    if (error instanceof OutOfOrder)
      return { copy: undefined, encrypted: found }
    throw error
  } finally {
    await disk?.close()
  }
}

/** Decrypt a piece from its copy on disk, or keep it as stored. */
async function fromDisk(
  options: GetPieceOptions,
  decrypt: DecryptRoot,
  copy: OnDisk
): Promise<GetPieceResult> {
  const { indexer } = copy
  const [root, ...more] = indexer.roots ?? []
  if (!root || more.length > 0) {
    if (decrypt.mode === 'require') {
      throw invalid(
        `${options.pieceCid} is not a CAR with one root, so it holds no encrypted upload.`
      )
    }
    return keep(options, copy)
  }
  checkRoot(root, options.rootCid)
  try {
    return {
      decrypted: await decryptPieceCar({
        car: copy.car,
        blocks: copy.blocks,
        repeats: copy.repeats,
        complete: indexer.complete,
        root,
        decrypt,
        notFile: options.notFile,
        url: copy.url,
        signal: options.signal,
      }),
      rootCid: toCidV1(root).toString(),
    }
  } catch (error) {
    if (!(error instanceof PlainRoot)) throw error
    return keep(options, copy)
  }
}

/** Move a checked copy of the piece to `output`, as stored. */
async function keep(
  options: GetPieceOptions,
  copy: OnDisk
): Promise<GetPieceResult> {
  if (options.output === undefined) {
    throw new Error('A piece kept as stored needs an output.')
  }
  const output = resolve(options.output)
  // An interrupt before publishing leaves nothing. Without `--force`,
  // `publishStaged` links atomically so concurrent runs cannot overwrite.
  options.signal?.throwIfAborted()
  await publishStaged(copy.car, output, {
    kind: 'file',
    overwrite: options.overwrite,
    shown: options.output,
  })
  return { output, size: copy.size, url: copy.url }
}
