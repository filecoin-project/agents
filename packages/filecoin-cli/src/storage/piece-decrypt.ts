import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CarIndexer } from '@filecoin-project/car'
import { type Cid, parseCid, sameCid, toCidV1 } from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { ErrorCodes, notFound } from '../errors.ts'
import { createPieceHasher } from './commp.ts'
import type { DecryptRoot, DownloadDagResult } from './dag.ts'
import {
  carBlockKey,
  decryptPieceCar,
  PlainRoot,
  readPieceCarPrefix,
} from './dag-root.ts'
import { publishStaged, writeAll } from './files.ts'
import { fetchContent } from './get.ts'
import { describe } from './pack.ts'
import type { Fetch } from './types.ts'

/** Options shared by {@link getPiece} and {@link readPiecePrefix}. */
type PieceSourceOptions = {
  /** Curio `/public/{pieceCid}`, or a filecoin-api `/get/{pieceCid}` URL. */
  url: string
  pieceCid: string
  /** The IPFS root CID local state records for the piece, if any. */
  rootCid?: string | undefined
  notFound?: () => CliError
  fetch?: Fetch
  signal?: AbortSignal
}

/** Options for {@link getPiece}. */
export type GetPieceOptions = PieceSourceOptions & {
  /**
   * Where the piece goes when it is kept as stored. Temporary copies are staged
   * beside it, or in the working directory when omitted (as with `strict`,
   * which never keeps the piece).
   */
  output?: string | undefined
  /** Decrypt a piece that holds an encrypted upload. */
  decrypt?: DecryptRoot | undefined
}

/** Options for {@link readPiecePrefix}. */
export type ReadPiecePrefixOptions<T> = PieceSourceOptions & {
  /** Private directory where the piece is staged while verified and read. */
  stagingDir: string
  /** Error when the root is not a single file (such as a folder or symlink). */
  notFile?: (() => Error) | undefined
  /** Consume verified bytes of the root file (such as the FEE header and chunk 0). */
  read(envelope: ReadableStream<Uint8Array>): Promise<T>
}

/** Result of {@link getPiece}. */
export type GetPieceResult =
  | { decrypted: DownloadDagResult; rootCid: string }
  | { output: string; size: number; url: string }

/** Where the first section of each block in a CAR on disk sits, by {@link carBlockKey}. */
type BlockIndex = Map<string, { offset: number; length: number }>

/** A piece downloaded to staging and verified against its PieceCID. */
type OnDisk = {
  car: string
  size: number
  url: string
  indexer: CarIndexer
  blocks: BlockIndex
}

/** Creates the staging directory the first time a download needs it. */
type Stage = () => Promise<string>

/** A `verification_failed` error. */
function invalid(message: string): CliError {
  return new CliError({ code: ErrorCodes.verificationFailed, message })
}

/** Check a CAR's root against the root local state records, if any. */
function checkRoot(root: Cid, expected: string | undefined): void {
  if (expected && !sameCid(root, parseCid(expected))) {
    throw invalid(`The CAR root is ${describe(root)}, expected ${expected}.`)
  }
}

/**
 * Run `step` with a lazy `.filecoin-partial-XXXXXX` staging directory inside
 * `dir`, created only after the HTTP response passes its checks and always
 * removed on exit.
 */
async function withStaging<T>(
  dir: string,
  privateDir: boolean,
  step: (stage: Stage) => Promise<T>
): Promise<T> {
  let staging: string | undefined
  const stage: Stage = async () => {
    if (staging) return staging
    await mkdir(
      dir,
      privateDir ? { recursive: true, mode: 0o700 } : { recursive: true }
    )
    staging = await mkdtemp(join(dir, '.filecoin-partial-'))
    return staging
  }
  try {
    return await step(stage)
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Download a piece once to staging and verify it against its PieceCID. Without
 * `decrypt`, the verified piece is published at `output`. With `decrypt`, a
 * single-root CAR holding an encrypted upload is decrypted from the verified
 * staged copy regardless of block order, and any other piece is kept as stored
 * at `output` unless `decrypt.mode` is `strict`.
 */
export async function getPiece(
  options: GetPieceOptions
): Promise<GetPieceResult> {
  const dir =
    options.output === undefined
      ? resolve('.')
      : dirname(resolve(options.output))
  return await withStaging(dir, false, async (stage) => {
    const { decrypt } = options
    const copy = await download(options, stage, Boolean(decrypt))
    if (!decrypt) return await keep(options, copy)
    const [root, ...more] = copy.indexer.roots ?? []
    if (!root || more.length > 0) {
      if (decrypt.mode === 'strict') {
        throw invalid(
          `${options.pieceCid} is not a CAR with one root, so it holds no encrypted upload.`
        )
      }
      return await keep(options, copy)
    }
    checkRoot(root, options.rootCid)
    try {
      return {
        decrypted: await decryptPieceCar({
          car: copy.car,
          blocks: copy.blocks,
          complete: copy.indexer.complete,
          root,
          decrypt,
          url: copy.url,
          signal: options.signal,
        }),
        rootCid: toCidV1(root).toString(),
      }
    } catch (error) {
      if (!(error instanceof PlainRoot)) throw error
      return await keep(options, copy)
    }
  })
}

/**
 * Download a piece once into `stagingDir`, verify its full PieceCID, check its
 * single CAR root, and pass verified bytes of the root file to `options.read`.
 * Used by `filecoin share` for bare PieceCIDs and non-DFS `/public` CARs.
 */
export async function readPiecePrefix<T>(
  options: ReadPiecePrefixOptions<T>
): Promise<{ value: T; rootCid: string; url: string }> {
  return await withStaging(resolve(options.stagingDir), true, async (stage) => {
    const copy = await download(options, stage, true)
    const [root, ...more] = copy.indexer.roots ?? []
    if (!root || more.length > 0) {
      throw invalid(
        `${options.pieceCid} is not a CAR with one root, so it holds no encrypted upload.`
      )
    }
    checkRoot(root, options.rootCid)
    const value = await readPieceCarPrefix({
      car: copy.car,
      blocks: copy.blocks,
      complete: copy.indexer.complete,
      root,
      notFile: options.notFile,
      read: options.read,
      signal: options.signal,
    })
    return { value, rootCid: toCidV1(root).toString(), url: copy.url }
  })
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

/**
 * Download the piece to a new file in staging, hash and verify its PieceCID,
 * and index its CAR sections when `indexCar` is true.
 */
async function download(
  options: PieceSourceOptions,
  stage: Stage,
  indexCar: boolean
): Promise<OnDisk> {
  const response = await fetchContent(options.url, {
    notFound:
      options.notFound ??
      (() => notFound(`No provider serves ${options.pieceCid}.`)),
    fetch: options.fetch,
    signal: options.signal,
  })
  const car = await cancelOnFailure(response, async () =>
    join(await stage(), 'copy')
  )
  const indexer = new CarIndexer()
  const blocks: BlockIndex = new Map()
  const index = (entry: { cid: Cid; offset: number; length: number }) => {
    const key = carBlockKey(entry.cid)
    if (!blocks.has(key)) blocks.set(key, entry)
  }
  const hasher = createPieceHasher()
  let pendingHash: Promise<unknown> | undefined
  let size = 0
  let actual: string
  const handle = await cancelOnFailure(response, () => open(car, 'wx'))
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      if (chunk.length > 0) {
        await pendingHash
        pendingHash = hasher.writeAsync(chunk)
      }
      size += chunk.length
      await writeAll(handle, chunk)
      if (indexCar) indexer.push(chunk, index)
    }
    await pendingHash
    pendingHash = undefined
    actual = (await hasher.digestAsync()).toString()
  } finally {
    await pendingHash?.catch(() => undefined)
    hasher.free()
    await handle.close()
  }
  if (actual !== options.pieceCid) {
    throw invalid(
      `Downloaded bytes hash to ${actual}, expected ${options.pieceCid}.`
    )
  }
  const url = response.url || options.url
  return { car, size, url, indexer, blocks }
}

/** Move a verified copy of the piece to `output`, as stored. */
async function keep(
  options: GetPieceOptions,
  copy: OnDisk
): Promise<GetPieceResult> {
  if (options.output === undefined) {
    throw new Error('A piece kept as stored needs an output.')
  }
  const output = resolve(options.output)
  options.signal?.throwIfAborted()
  await publishStaged(copy.car, output, {
    kind: 'file',
    shown: options.output,
  })
  return { output, size: copy.size, url: copy.url }
}
