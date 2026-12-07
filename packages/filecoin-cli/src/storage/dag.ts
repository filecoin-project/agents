import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, open, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import {
  CarError,
  DEFAULT_MAX_HEADER_BYTES,
  DEFAULT_MAX_SECTION_BYTES,
  openCar,
} from '@filecoin-project/car'
import {
  ENVELOPE_PROBE_BYTES,
  isEnvelope,
} from '@filecoin-project/encryption/envelope'
import {
  type Block,
  type Cid,
  decodeUnixfsNode,
  hamtPrefixLength,
  IDENTITY_CODE,
  RAW_CODEC,
  sameCid,
  toCidV1,
  UnixFSError,
  type UnixFSNode,
} from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { CID } from 'multiformats/cid'
import { ErrorCodes } from '../errors.ts'
import { claimOutput, publishStaged, readFully, writeAll } from './files.ts'
import { type FetchContentOptions, fetchContent } from './get.ts'
import { assertBlock, describe } from './pack.ts'

/**
 * `Accept` header for a trustless-gateway CAR whose blocks come depth-first,
 * parent before children, with every repeated block sent again. Curio serves
 * `/ipfs/{cid}` this way through frisbii. {@link downloadDag} also reads a
 * depth-first CAR that sends each block once, as Kubo's `dag export` and
 * boxo's gateway do by default.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/#car-responses
 * @see https://github.com/ipld/frisbii
 */
export const DFS_CAR_ACCEPT =
  'application/vnd.ipld.car;version=1;order=dfs;dups=y'

/** Options for {@link downloadDag}. */
export type DownloadDagOptions = {
  /**
   * A trustless-gateway URL for the root, such as Curio's
   * `/ipfs/{rootCid}`, or a filecoin-api `/get/{rootCid}` URL that
   * redirects to one.
   */
  url: string
  rootCid: string
  /** File or directory to extract the root into; must be absent. */
  output: string
  /** Replace an existing file at `output`; a directory is never replaced. */
  overwrite?: boolean
  /** Error for a 404, such as content the provider has not indexed yet. */
  notFound?: FetchContentOptions['notFound']
  /** Decrypt a root file that is an encrypted upload, instead of writing it. */
  decrypt?: DecryptRoot
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

/** What {@link DecryptRoot.open} wrote. */
export type Decrypted = {
  kind: 'file' | 'folder'
  /** The written file or directory. */
  output: string
  size: number
  files: number
}

/**
 * A decryption that has checked every byte and holds its output staged,
 * until {@link downloadDag} knows the download is complete too.
 */
export type StagedDecryption = {
  /** Move the output into place. */
  publish(): Promise<Decrypted>
  /** Remove the staged output. */
  discard(): Promise<void>
}

/**
 * How {@link downloadDag} treats a root file that is an FEE envelope. With
 * `require`, the root must be one file and every byte of it goes to `open`,
 * for a resource that local state records as encrypted. With `detect`, the
 * walk holds the first {@link ENVELOPE_PROBE_BYTES} of a root file, or all of
 * a smaller one, and streams the file to `open` only when they parse as an
 * envelope; anything else is written as a plain download.
 */
export type DecryptRoot = {
  mode: 'require' | 'detect'
  /**
   * Decrypt the envelope bytes as they arrive into a staged output, which
   * `downloadDag` publishes only once the CAR has ended and the walk has
   * checked every block. The stream errors when the download fails, and
   * `open` must then remove anything it wrote. Rejecting cancels the
   * download.
   */
  open(envelope: ReadableStream<Uint8Array>): Promise<StagedDecryption>
}

/** Result of {@link downloadDag}. */
export type DownloadDagResult = {
  /** `folder` when the root is a UnixFS directory, else `file`. */
  kind: 'file' | 'folder'
  /** The written file or directory. */
  output: string
  /** Bytes written to `output`: the sum of the extracted files' sizes. */
  size: number
  files: number
  /** URL the CAR came from, after redirects. */
  url: string
  /** Set when the root was an encrypted upload that `decrypt` opened. */
  encrypted?: true
}

/** Where the bytes of a file go: a file on disk, or a decryption. */
type Out = {
  write(bytes: Uint8Array): Promise<void>
  /** The file is complete. */
  close(): Promise<void>
  /** The walk failed: release the file, and fail a decryption with `reason`. */
  abort(reason: unknown): Promise<void>
  /**
   * Read back bytes written at `offset`, for a repeat the CAR left out.
   * Undefined when they can't be read back, as for bytes already decrypted.
   */
  read(offset: number, length: number): Promise<Uint8Array | undefined>
  /** Whether `path` holds the bytes, so a repeat of the whole file is a copy. */
  readonly onDisk: boolean
}

/** A file being written, fed by its blocks in order. */
type Sink = {
  out: Out
  path: string
  written: number
  expected: number
  /** Key of the file's root block, for a whole file that repeats later. */
  key?: string
}

/** Where the bytes of a raw block were written. */
type Span = { out: Out; offset: number; length: number }

/** What a block is to the walk: a named entry, a file's chunk, or a HAMT shard. */
type Role =
  | { kind: 'entry'; path: string; root?: boolean }
  | { kind: 'chunk'; sink: Sink }
  | { kind: 'shard'; path: string }

/** One step of the walk: a block to expect next, or a file to close. */
type Frame = { cid: Cid; role: Role } | { close: Sink }

/** Map key of a block, the same for its CIDv0 and CIDv1. */
function keyOf(cid: Cid): string {
  return toCidV1(cid).toString()
}

/** Read `length` bytes at `offset` from a file already written. */
async function readAt(
  path: string,
  offset: number,
  length: number
): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const bytes = await readFully(handle, offset, length)
    if (!bytes) throw new Error(`${path} is shorter than written.`)
    return bytes
  } finally {
    await handle.close()
  }
}

/** An {@link Out} that writes a new file at `path`, which must be absent. */
async function fileOut(path: string): Promise<Out> {
  const handle = await open(path, 'wx')
  return {
    onDisk: true,
    write: (bytes) => writeAll(handle, bytes),
    close: () => handle.close(),
    abort: () => handle.close(),
    read: (offset, length) => readAt(path, offset, length),
  }
}

/**
 * The decryption's side of the stream closed while the walk was writing to
 * it: the decryption failed, and its error is the one to report.
 */
class DecryptionClosed extends Error {
  override name = 'DecryptionClosed'
}

/**
 * An {@link Out} that streams a root file's bytes to `decrypt`. A write waits
 * until the decryption takes the bytes, so a slow disk slows the download
 * instead of filling memory. `decrypting` settles with the decryption.
 */
function decryptOut(decrypt: DecryptRoot): {
  out: Out
  decrypting: Promise<StagedDecryption>
} {
  let controller: TransformStreamDefaultController<Uint8Array> | undefined
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (c) => {
      controller = c
    },
  })
  const writer = writable.getWriter()
  // Erroring the stream rejects a write in progress, which an abort would
  // wait behind while nothing reads.
  const fail = (reason: unknown) => {
    try {
      controller?.error(reason)
    } catch {
      // Already closed or errored.
    }
  }
  const decrypting = decrypt.open(readable)
  // A decryption that fails, even before it reads, fails the next write.
  decrypting.catch(fail)
  const closed = () => {
    throw new DecryptionClosed('The decryption stopped reading.')
  }
  return {
    decrypting,
    out: {
      onDisk: false,
      write: (bytes) => writer.write(bytes).catch(closed),
      close: () => writer.close().catch(closed),
      abort: (reason) => {
        fail(reason)
        return Promise.resolve()
      },
      read: () => Promise.resolve(undefined),
    },
  }
}

/**
 * The {@link Out} of a root file when `get` may decrypt it: it holds the
 * first `probe` bytes, or the whole file when it is smaller, then lets
 * `choose` pick where the file goes from those bytes, and passes them on.
 */
function probeOut(
  probe: number,
  choose: (head: Uint8Array) => Promise<Out>
): Out & { held(): Uint8Array } {
  // One buffer that grows by doubling: a read for a repeat the walk
  // rebuilds copies only that span, never everything held.
  let buffer = new Uint8Array(0)
  let held = 0
  let target: Out | undefined
  const decide = async (): Promise<Out> => {
    const bytes = buffer.slice(0, held)
    buffer = new Uint8Array(0)
    held = 0
    target = await choose(bytes)
    if (bytes.length) await target.write(bytes)
    return target
  }
  return {
    held: () => buffer.slice(0, held),
    get onDisk() {
      return target?.onDisk ?? false
    },
    async write(bytes) {
      if (target) return target.write(bytes)
      if (held + bytes.length > buffer.length) {
        const grown = new Uint8Array(
          Math.max(buffer.length * 2, held + bytes.length, 4096)
        )
        grown.set(buffer.subarray(0, held))
        buffer = grown
      }
      buffer.set(bytes, held)
      held += bytes.length
      if (held >= probe) await decide()
    },
    async close() {
      await (target ?? (await decide())).close()
    },
    async abort(reason) {
      await target?.abort(reason)
    },
    read(offset, length) {
      if (target) return target.read(offset, length)
      return Promise.resolve(
        offset + length <= held
          ? buffer.slice(offset, offset + length)
          : undefined
      )
    },
  }
}

/**
 * How an error names a file of the walk: its path, or `The root file` for a
 * walk with no output path, such as one that only decrypts.
 */
function named(sink: { path: string }): string {
  return sink.path || 'The root file'
}

/** A `verification_failed` error. */
function invalid(message: string): CliError {
  return new CliError({ code: ErrorCodes.verificationFailed, message })
}

/** A CARv1 stream read one section at a time; see {@link readCar}. */
type CarStream = {
  /** The first root in the header, the only one `get` checks. */
  root: Cid | undefined
  /** How many roots the header names. */
  roots: number
  /** The next block, or `undefined` at the end of the stream. */
  next(): Promise<Block | undefined>
}

/**
 * Read a CARv1 stream from `body` with `@filecoin-project/car`, checking each
 * declared length before reading the header or section in full. A header over
 * {@link DEFAULT_MAX_HEADER_BYTES}, a section over
 * {@link DEFAULT_MAX_SECTION_BYTES}, a CARv2 header, and any other framing
 * error fail with `verification_failed`. An error of `body` itself, such as
 * an abort, passes through unchanged. Exported for tests.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 */
export async function readCar(
  body: AsyncIterable<Uint8Array>,
  url: string
): Promise<CarStream> {
  const wrap = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (error) {
      if (error instanceof CarError) {
        throw invalid(`${url} sent an invalid CAR: ${error.message}.`)
      }
      throw error
    }
  }
  const reader = await wrap(() =>
    openCar(body, {
      maxHeaderBytes: DEFAULT_MAX_HEADER_BYTES,
      maxSectionBytes: DEFAULT_MAX_SECTION_BYTES,
    })
  )
  return {
    root: reader.roots[0],
    roots: reader.roots.length,
    next: () => wrap(() => reader.next()),
  }
}

/**
 * Check that a trustless-gateway response carries a depth-first CAR content
 * type, cancelling the body if not. Returns whether repeated blocks may be
 * omitted (`dups!=y`) and must be rebuilt by the walk.
 */
async function checkCarResponse(
  response: Response & { body: ReadableStream<Uint8Array> },
  url: string
): Promise<boolean> {
  const type = response.headers.get('content-type') ?? ''
  if (!type.startsWith('application/vnd.ipld.car')) {
    await response.body.cancel()
    throw invalid(`${url} returned ${type || 'no content type'}, not a CAR.`)
  }
  if (/order=(?!dfs)/.test(type)) {
    await response.body.cancel()
    throw invalid(`${url} returned ${type}, not a depth-first CAR.`)
  }
  // With `dups=y` every repeat arrives again, so there is nothing to keep.
  return !/dups=y/.test(type)
}

/** An `unsafe_path` error. */
function unsafe(message: string): CliError {
  return new CliError({ code: ErrorCodes.unsafePath, message })
}

/**
 * Download a UnixFS DAG as a depth-first CAR stream and extract it into
 * `output` while it arrives, so no CAR is written to disk. Each block must
 * be the next one the walk from the root expects, and its bytes must hash
 * to its CID. The walk starts at `rootCid` and follows only links of blocks
 * already checked, so the extracted tree is exactly the root's. The tree is
 * staged in a unique `.filecoin-partial-<uuid>` directory beside `output`,
 * then published into place with {@link publishStaged}.
 *
 * A CAR may send a repeated block again (`dups=y`) or only once. Unless the
 * response declares `dups=y`, the walk rebuilds a block it already wrote
 * when the stream moves past it: a whole file is copied, a raw block is
 * read back from where it was written, and a dag-pb node is walked again
 * from a copy kept in memory. The CAR order must be `dfs`.
 *
 * Only CARv1 is read. A header over {@link MAX_CAR_HEADER} or a section
 * over {@link MAX_CAR_SECTION} fails with `verification_failed` before its
 * bytes are read in full.
 *
 * Supports UnixFS files, directories and HAMT-sharded directories, with
 * dag-pb and raw blocks. Symlinks and entry names that leave the output
 * directory are rejected with `unsafe_path`.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/
 * @see https://specs.ipfs.tech/unixfs/
 */
export async function downloadDag(
  options: DownloadDagOptions
): Promise<DownloadDagResult> {
  const { decrypt } = options
  const output = resolve(options.output)
  const overwrite = Boolean(options.overwrite)
  // `output` takes the download only when it is not decrypted: with
  // `decrypt`, it is checked once the walk knows. Each run stages in its own
  // sibling directory so concurrent downloads cannot interfere.
  const staging = join(dirname(output), `.filecoin-partial-${randomUUID()}`)
  const tmp = join(staging, 'entry')
  let prepared = false
  const prepare = async () => {
    if (prepared) return
    await mkdir(dirname(output), { recursive: true })
    await mkdir(staging, { mode: 0o700 })
    prepared = true
  }
  const claim = async (kind: 'file' | 'folder') => {
    await claimOutput(output, { kind, overwrite, shown: options.output })
    if (decrypt) await prepare()
  }
  if (!decrypt) await claim('file')
  const root = CID.parse(options.rootCid)
  // Aborted when the walk fails, so the provider stops sending: leaving the
  // block loop does not cancel the body under the CAR reader.
  const stop = new AbortController()
  const response = await fetchContent(options.url, {
    accept: DFS_CAR_ACCEPT,
    notFound: options.notFound,
    fetch: options.fetch,
    signal: options.signal
      ? AbortSignal.any([options.signal, stop.signal])
      : stop.signal,
  })
  const url = response.url || options.url
  const reuse = await checkCarResponse(response, url)

  return await extract({
    root,
    tmp,
    reuse,
    url,
    hooks: {
      claim,
      decrypt,
      // Stop the download as soon as the decryption fails.
      stop: () => stop.abort(),
    },
    feed: async (walk) => {
      // Create the staging directory inside extract so any mkdir error aborts the fetch.
      if (!decrypt) await prepare()
      const car = await readCar(response.body as AsyncIterable<Uint8Array>, url)
      if (car.root && !sameCid(root, car.root)) {
        throw invalid(
          `CAR root is ${describe(car.root)}, expected ${describe(root)}.`
        )
      }
      for (let block = await car.next(); block; block = await car.next()) {
        await walk.next(block.cid, block.bytes)
      }
    },
    publish: async (walk) => {
      if (!prepared) throw new Error('The walk ended without decrypting.')
      options.signal?.throwIfAborted()
      await publishStaged(tmp, output, {
        kind: walk.kind,
        overwrite,
        shown: options.output,
      })
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      return {
        kind: walk.kind,
        output,
        size: walk.bytes,
        files: walk.files,
        url,
      }
    },
    cleanup: async () => {
      stop.abort()
      if (prepared) await rm(staging, { recursive: true, force: true })
    },
  })
}

/**
 * Run a walk of `root` over the blocks `feed` pushes, then move its output
 * into place: a decryption's staged output, or what `publish` moves for a
 * plain root. On failure, `cleanup` runs and a staged decryption is
 * discarded, and the decryption's error wins when it failed first.
 */
async function extract(args: {
  root: Cid
  tmp: string
  reuse: boolean
  url: string
  hooks: WalkHooks
  feed(walk: DagWalk): Promise<void>
  publish(walk: DagWalk): Promise<DownloadDagResult>
  cleanup(): Promise<void>
}): Promise<DownloadDagResult> {
  const { url } = args
  const walk = new DagWalk(args.root, args.tmp, args.reuse, args.hooks)
  try {
    await args.feed(walk)
    await walk.end()
    if (walk.decrypting) {
      // The CAR has ended and every block checked out: only now does the
      // decrypted output move into place.
      const staged = await walk.decrypting
      return { ...(await staged.publish()), url, encrypted: true }
    }
    return await args.publish(walk)
  } catch (error) {
    await walk.abort(error)
    await args.cleanup()
    // Wait for the decryption to settle, and remove a staged output: the
    // download failed after the decryption checked every byte it got. When
    // the decryption failed first, the walk's error is only the download it
    // stopped.
    const settled = await walk.decrypting?.then(
      (staged) => ({ staged }),
      (reason: unknown) => ({ reason })
    )
    if (settled && 'staged' in settled) await settled.staged.discard()
    if (
      settled &&
      'reason' in settled &&
      (walk.decryptFailedFirst || error instanceof DecryptionClosed)
    ) {
      throw settled.reason
    }
    throw error
  }
}

/**
 * The walk met a block other than the one it needs next. The CAR may hold
 * every block in another order, which only a source that reads any block,
 * such as a CAR on disk, can follow.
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

/** A no-op {@link StagedDecryption} for callers that only verify a prefix or labels without writing output. */
export function noopStaged(onPublish?: () => void): StagedDecryption {
  return {
    publish: () => {
      onPublish?.()
      return Promise.resolve({ kind: 'file', output: '', size: 0, files: 1 })
    },
    discard: () => Promise.resolve(),
  }
}

/** Options for {@link decryptCarStream}. */
export type DecryptCarStreamOptions = {
  root: Cid
  decrypt: DecryptRoot
  /** Error when the root is a folder instead of one file (with `mode: 'require'`). */
  notFile?: (() => Error) | undefined
  /** URL the CAR comes from, for the result. */
  url: string
  /** The CAR's next block, or undefined once it has ended. */
  next(): Promise<{ cid: Cid; bytes: Uint8Array } | undefined>
  /**
   * Runs once the CAR has ended and the walk is complete, before the output
   * is published, such as to check the bytes against a PieceCID. Throw to
   * publish nothing.
   */
  verify(): Promise<void>
  /** Called when the decryption fails first: stop the download. */
  stop(): void
}

/**
 * A {@link DecryptRoot} that records whether the walk found the envelope and
 * handed it to the decryption.
 */
function tracked(decrypt: DecryptRoot): {
  decrypt: DecryptRoot
  found(): boolean
} {
  let found = false
  return {
    decrypt: {
      mode: decrypt.mode,
      open: (envelope) => {
        found = true
        return decrypt.open(envelope)
      },
    },
    found: () => found,
  }
}

/**
 * The error to report for a walk that failed. With `detect`, before the
 * envelope, a root the walk can't read as UnixFS (`verification_failed` or
 * `unsafe_path`) is not an encrypted upload either, so the error becomes a
 * {@link PlainRoot}. It stays as it is when the bytes the probe already
 * holds parse as an envelope, such as for a block missing after the first,
 * and for a block out of order, since the CAR may only be in another order.
 * Any other error, such as a read that failed or an interrupt, stays too.
 */
async function plainOr(
  error: unknown,
  mode: DecryptRoot['mode'],
  found: boolean,
  walk: DagWalk | undefined
): Promise<unknown> {
  if (
    mode === 'detect' &&
    !found &&
    !(error instanceof OutOfOrder) &&
    error instanceof CliError &&
    (error.code === ErrorCodes.verificationFailed ||
      error.code === ErrorCodes.unsafePath) &&
    !(await isEnvelope(walk?.held() ?? new Uint8Array(0)))
  ) {
    return new PlainRoot('The root is not an encrypted upload.', {
      cause: error,
    })
  }
  return error
}

/**
 * Decrypt the encrypted upload a CAR stream holds, as {@link downloadDag}
 * does for `/ipfs`, from blocks that must come in the walk's depth-first
 * order. A repeat sent once is rebuilt as {@link downloadDag} rebuilds it.
 * With `detect`, a root that is not one envelope file throws
 * {@link PlainRoot}, as for {@link decryptPieceCar}.
 */
export async function decryptCarStream(
  options: DecryptCarStreamOptions
): Promise<DownloadDagResult> {
  const plain = (): Promise<never> =>
    Promise.reject(new PlainRoot('The root is not an encrypted upload.'))
  const { decrypt, found } = tracked(options.decrypt)
  let walked: DagWalk | undefined
  try {
    return await extract({
      root: options.root,
      tmp: '',
      reuse: true,
      url: options.url,
      hooks: {
        claim: plain,
        decrypt,
        notFile: options.notFile,
        stop: options.stop,
      },
      feed: async (walk) => {
        walked = walk
        for (
          let block = await options.next();
          block;
          block = await options.next()
        ) {
          await walk.next(block.cid, block.bytes)
        }
        await walk.end()
        await options.verify()
      },
      publish: plain,
      // Nothing was written outside the decryption's own staging.
      cleanup: () => Promise.resolve(),
    })
  } catch (error) {
    if (error instanceof PlainRoot) throw error
    throw await plainOr(error, decrypt.mode, found(), walked)
  }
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
  /**
   * Every later section of a CID that `blocks` already has. Each must match
   * its CID too, as the walk checks every section of a CAR it streams.
   */
  repeats?: readonly { cid: Cid; offset: number; length: number }[]
  /** Whether the CAR ends at the end of a section. */
  complete: boolean
  root: Cid
  decrypt: DecryptRoot
  /** Error when the root is a folder instead of one file (with `mode: 'require'`). */
  notFile?: (() => Error) | undefined
  /** URL the CAR came from, for the result. */
  url: string
  signal?: AbortSignal | undefined
}

/** The key of a block in {@link DecryptPieceCarOptions.blocks}. */
export function carBlockKey(cid: Cid): string {
  return keyOf(cid)
}

/**
 * Decrypt the encrypted upload a stored CAR holds. The CAR may list its
 * blocks in any order: the walk reads each block it needs next from `car`
 * and checks it against its CID, as for a download. With `detect`, any root
 * that is not one envelope file throws {@link PlainRoot} before anything is
 * written, even one the walk can't read, such as a DAG-CBOR root. Once the
 * envelope is found, and always with `require`, a failure is reported as
 * it is.
 */
export async function decryptPieceCar(
  options: DecryptPieceCarOptions
): Promise<DownloadDagResult> {
  const { signal } = options
  const handle = await open(options.car, 'r')
  const plain = (): Promise<never> =>
    Promise.reject(new PlainRoot('The root is not an encrypted upload.'))
  const { decrypt, found } = tracked(options.decrypt)
  let walked: DagWalk | undefined
  try {
    return await extract({
      root: options.root,
      tmp: '',
      reuse: false,
      url: options.url,
      hooks: {
        claim: plain,
        decrypt,
        notFile: options.notFile,
        // Nothing to stop: the next write to the decryption fails instead.
        stop: () => undefined,
      },
      feed: async (walk) => {
        walked = walk
        const read = new Set<string>()
        for (
          let cid = await walk.expected();
          cid;
          cid = await walk.expected()
        ) {
          signal?.throwIfAborted()
          const key = keyOf(cid)
          const at = options.blocks.get(key)
          if (!at) throw invalid(`The CAR has no block ${describe(cid)}.`)
          const bytes = await readFully(handle, at.offset, at.length)
          if (!bytes) {
            throw invalid(`The CAR ends inside block ${describe(cid)}.`)
          }
          read.add(key)
          await walk.next(cid, bytes)
        }
        // The same rules as a CAR read in order: it ends at a section, every
        // section matches its CID, and it holds no block outside the DAG,
        // save identity blocks.
        if (!options.complete) {
          throw invalid('The CAR ends inside a section.')
        }
        for (const repeat of options.repeats ?? []) {
          signal?.throwIfAborted()
          const bytes = await readFully(handle, repeat.offset, repeat.length)
          if (!bytes) {
            throw invalid(`The CAR ends inside block ${describe(repeat.cid)}.`)
          }
          await assertBlock(repeat.cid, bytes)
        }
        for (const key of options.blocks.keys()) {
          if (read.has(key)) continue
          const cid = CID.parse(key)
          if (cid.multihash.code === IDENTITY_CODE) continue
          throw invalid(`The CAR holds block ${describe(cid)} outside the DAG.`)
        }
        signal?.throwIfAborted()
      },
      publish: plain,
      // Nothing was written outside the decryption's own staging.
      cleanup: () => Promise.resolve(),
    })
  } catch (error) {
    if (error instanceof PlainRoot) throw error
    throw await plainOr(error, decrypt.mode, found(), walked)
  } finally {
    await handle.close()
  }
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
  fetch?: typeof globalThis.fetch | undefined
  signal?: AbortSignal | undefined
}

/**
 * Fetch and verify only the leading blocks of a single-file root DAG from a
 * depth-first CAR stream, stopping the HTTP transfer as soon as `read`
 * resolves. Every block pushed to `read` is checked against `rootCid` and its
 * verified links, so a dishonest gateway cannot swap in another upload's
 * header. Used by `filecoin share` to read and authenticate an envelope
 * prefix without downloading the full upload.
 */
export async function readRootFilePrefix<T>(
  options: ReadRootPrefixOptions<T>
): Promise<{ value: T; url: string }> {
  const root = CID.parse(options.rootCid)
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
  const reuse = options.requireCarType
    ? await checkCarResponse(response, url)
    : true
  let finished: { value: T } | undefined
  const decrypt: DecryptRoot = {
    mode: 'require',
    open: async (envelope) => {
      const value = await options.read(envelope)
      finished = { value }
      stop.abort()
      return noopStaged()
    },
  }
  const walk = new DagWalk(root, '', reuse, {
    claim: () => Promise.reject(new Error('Not reached.')),
    decrypt,
    notFile: options.notFile,
    stop: () => stop.abort(),
  })
  try {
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
    for (let block = await car.next(); block; block = await car.next()) {
      await walk.next(block.cid, block.bytes)
      if (finished) break
    }
    if (!finished) {
      await walk.end()
      if (!walk.decrypting) {
        throw new Error('The walk ended without reading the root file.')
      }
      await walk.decrypting
    }
    options.signal?.throwIfAborted()
    if (!finished) {
      throw new Error('The prefix reader ended without a result.')
    }
    return { value: finished.value, url }
  } catch (error) {
    stop.abort()
    await walk.abort(error)
    const settled = await walk.decrypting?.then(
      () => ({ ok: true as const }),
      (reason: unknown) => ({ reason })
    )
    options.signal?.throwIfAborted()
    if (finished) return { value: finished.value, url }
    if (
      settled &&
      'reason' in settled &&
      (walk.decryptFailedFirst || error instanceof DecryptionClosed)
    ) {
      throw settled.reason
    }
    throw error
  } finally {
    stop.abort()
  }
}

/** What {@link DagWalk} calls out to. */
type WalkHooks = {
  /** Check that the output can take a plain root of this kind. */
  claim(kind: 'file' | 'folder'): Promise<void>
  decrypt?: DecryptRoot | undefined
  /** Error for a folder root when `decrypt.mode` is `require`. */
  notFile?: (() => Error) | undefined
  /** Called when the decryption fails before the walk does. */
  stop(): void
}

/**
 * The verifying walk of {@link downloadDag}: a stack of the blocks still
 * expected, in the depth-first order of the CAR. When `reuse` is set, it
 * remembers where each block went, so a repeat the CAR leaves out can be
 * rebuilt from the output: about 100 bytes per raw block, plus the bytes of
 * each dag-pb node.
 */
class DagWalk {
  /** Kind of the root, known once its block arrives. */
  kind: 'file' | 'folder' = 'file'
  files = 0
  /** Bytes of the files written so far, copies of repeats included. */
  bytes = 0
  /** The decryption of the root, once the root is an envelope. */
  decrypting: Promise<StagedDecryption> | undefined
  /** Whether the decryption failed before the walk did. */
  decryptFailedFirst = false
  readonly #target: string
  readonly #stack: Frame[]
  readonly #open = new Set<Sink>()
  readonly #hooks: WalkHooks
  /** The root file's probe, while it may still hold the first bytes. */
  #probe: { held(): Uint8Array } | undefined
  #failed = false
  readonly #reuse: boolean
  /** Raw blocks by key: where their bytes were written. */
  readonly #spans = new Map<string, Span>()
  /** Dag-pb nodes by key: their checked bytes. */
  readonly #nodes = new Map<string, Uint8Array>()
  /** Finished whole files by the key of their root block. */
  readonly #files = new Map<string, { path: string; size: number }>()

  /** Start a walk that extracts `root` to `target`. */
  constructor(root: Cid, target: string, reuse: boolean, hooks: WalkHooks) {
    this.#target = target
    this.#reuse = reuse
    this.#hooks = hooks
    this.#stack = [
      { cid: root, role: { kind: 'entry', path: target, root: true } },
    ]
  }

  /** Check and extract the next block of the stream. */
  async next(cid: Cid, bytes: Uint8Array): Promise<void> {
    let frame: { cid: Cid; role: Role } | undefined
    for (;;) {
      await this.#settle()
      // #settle leaves a block frame on top, or an empty stack.
      frame = this.#stack.at(-1) as { cid: Cid; role: Role } | undefined
      if (frame && sameCid(frame.cid, cid)) break
      // A repeat the CAR left out: rebuild it, then match the next frame.
      if (frame && (await this.#rebuild(frame))) continue
      // A gateway may send an identity block that the walk read inline.
      if (cid.multihash.code === IDENTITY_CODE) return
      if (frame) {
        throw new OutOfOrder(
          `Expected block ${describe(frame.cid)}, got ${describe(cid)}.`
        )
      }
      throw invalid(
        `Unexpected block ${describe(cid)} after the end of the DAG.`
      )
    }
    this.#stack.pop()
    await assertBlock(cid, bytes)
    await this.#visit(frame.role, cid, bytes)
  }

  /** Finish the walk; fails if the stream ended before the DAG did. */
  async end(): Promise<void> {
    for (;;) {
      await this.#settle()
      const frame = this.#stack.at(-1) as { cid: Cid; role: Role } | undefined
      if (!frame) return
      if (await this.#rebuild(frame)) continue
      throw invalid(`The CAR ended before block ${describe(frame.cid)}.`)
    }
  }

  /**
   * The first bytes of the root file that the probe holds, before it chose
   * where the file goes. Empty once it chose, or when there is no probe.
   */
  held(): Uint8Array {
    return this.#probe?.held() ?? new Uint8Array(0)
  }

  /**
   * The block the walk needs next, once finished files are closed, or
   * undefined when the DAG is complete. A source that can read any block,
   * such as a CAR on disk, feeds the walk in this order.
   */
  async expected(): Promise<Cid | undefined> {
    await this.#settle()
    return (this.#stack.at(-1) as { cid: Cid } | undefined)?.cid
  }

  /**
   * Rebuild the block on top of the stack from the output, if the walk
   * already wrote it. Returns whether it did.
   */
  async #rebuild(frame: { cid: Cid; role: Role }): Promise<boolean> {
    if (!this.#reuse) return false
    const key = keyOf(frame.cid)
    const { role } = frame
    const file = this.#files.get(key)
    if (role.kind === 'entry' && file) {
      this.#stack.pop()
      await copyFile(
        file.path,
        role.path,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
      )
      this.files++
      this.bytes += file.size
      return true
    }
    const span = this.#spans.get(key)
    const node = span
      ? await span.out.read(span.offset, span.length)
      : this.#nodes.get(key)
    if (!node) return false
    this.#stack.pop()
    await this.#visit(role, frame.cid, node)
    return true
  }

  /** Close any file left open by a failed walk, and fail a decryption. */
  async abort(reason: unknown): Promise<void> {
    this.#failed = true
    await Promise.all([...this.#open].map((sink) => sink.out.abort(reason)))
    this.#open.clear()
  }

  /**
   * Run the frames that need no block: close finished files, and read
   * identity blocks, whose bytes are in their CID.
   */
  async #settle(): Promise<void> {
    for (let frame = this.#stack.at(-1); frame; frame = this.#stack.at(-1)) {
      if ('close' in frame) {
        this.#stack.pop()
        await this.#close(frame.close)
      } else if (frame.cid.multihash.code === IDENTITY_CODE) {
        this.#stack.pop()
        await this.#visit(frame.role, frame.cid, frame.cid.multihash.digest)
      } else {
        return
      }
    }
  }

  /** Extract one checked block according to its role. */
  async #visit(role: Role, cid: Cid, bytes: Uint8Array): Promise<void> {
    const key = this.#reuse ? keyOf(cid) : ''
    if (cid.code === RAW_CODEC) {
      if (role.kind === 'shard')
        throw invalid(`Shard ${describe(cid)} is a raw block.`)
      let sink: Sink
      if (role.kind === 'chunk') {
        sink = role.sink
      } else {
        await this.#found(role, 'file')
        sink = await this.#create(role, bytes.length, key)
      }
      if (this.#reuse && !this.#spans.has(key)) {
        this.#spans.set(key, {
          out: sink.out,
          offset: sink.written,
          length: bytes.length,
        })
      }
      await this.#write(sink, bytes)
      if (role.kind !== 'chunk') await this.#close(sink)
      return
    }
    let node: UnixFSNode
    try {
      node = decodeUnixfsNode(cid, bytes)
    } catch (error) {
      if (error instanceof UnixFSError) {
        throw invalid(`Block ${describe(cid)}: ${error.message}.`)
      }
      throw error
    }
    if (this.#reuse && !this.#nodes.has(key)) this.#nodes.set(key, bytes)

    if (node.kind === 'file') {
      if (role.kind === 'shard')
        throw invalid(`Shard ${describe(cid)} is a file.`)
      let sink: Sink
      if (role.kind === 'chunk') {
        sink = role.sink
      } else {
        await this.#found(role, 'file')
        sink = await this.#create(role, node.size, key)
        this.#stack.push({ close: sink })
      }
      if (node.data.length > 0) await this.#write(sink, node.data)
      for (let i = node.links.length - 1; i >= 0; i--) {
        const link = node.links[i]
        if (link) {
          this.#stack.push({ cid: link.cid, role: { kind: 'chunk', sink } })
        }
      }
      return
    }

    if (role.kind === 'chunk') {
      throw invalid(`File chunk ${describe(cid)} is a ${node.kind}.`)
    }
    if (node.kind === 'symlink') {
      if (role.kind === 'entry' && role.root && this.#hooks.notFile) {
        throw this.#hooks.notFile()
      }
      throw unsafe(`Refusing to write the symlink ${describe(cid)}.`)
    }
    if (node.fanout === undefined) {
      if (role.kind === 'shard')
        throw invalid(`Shard ${describe(cid)} is a directory.`)
      await this.#found(role, 'folder')
      await mkdir(role.path, { recursive: true })
      for (let i = node.links.length - 1; i >= 0; i--) {
        const link = node.links[i]
        if (link) {
          this.#stack.push({
            cid: link.hash,
            role: {
              kind: 'entry',
              path: this.#child(role.path, link.name ?? ''),
            },
          })
        }
      }
      return
    }
    if (role.kind === 'entry') {
      await this.#found(role, 'folder')
      await mkdir(role.path, { recursive: true })
    }
    // Each link name starts with its bucket index in hex; a name of only
    // the index is a sub-shard of the same directory.
    const pad = hamtPrefixLength(node.fanout)
    for (let i = node.links.length - 1; i >= 0; i--) {
      const link = node.links[i]
      if (!link) continue
      const name = link.name ?? ''
      this.#stack.push({
        cid: link.hash,
        role:
          name.length === pad
            ? { kind: 'shard', path: role.path }
            : {
                kind: 'entry',
                path: this.#child(role.path, name.slice(pad)),
              },
      })
    }
  }

  /**
   * Record the root's kind, the first time an entry is the root. A plain
   * folder claims the output here, and a plain file once its first bytes
   * show it is not an envelope.
   */
  async #found(role: Role, kind: 'file' | 'folder'): Promise<void> {
    if (!(role.kind === 'entry' && role.root)) return
    this.kind = kind
    const { decrypt } = this.#hooks
    if (kind === 'file' && decrypt) return
    if (decrypt?.mode === 'require') {
      throw (
        this.#hooks.notFile?.() ??
        invalid('The encrypted upload is a folder, not one encrypted file.')
      )
    }
    await this.#hooks.claim(kind)
  }

  /**
   * Path of the entry `name` in `dir`. Rejects an empty name, `.`, `..`, a
   * name with a path separator, and any path that resolves outside the
   * output.
   */
  #child(dir: string, name: string): string {
    if (
      name === '' ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\\')
    ) {
      throw unsafe(`Refusing entry name ${JSON.stringify(name)}.`)
    }
    const path = resolve(dir, name)
    if (!path.startsWith(this.#target + sep)) {
      throw unsafe(`Refusing to write outside the output: ${path}`)
    }
    return path
  }

  /**
   * Open a new file of the tree for writing; `key` names its root block. A
   * root file goes to the decryption when it is an envelope.
   */
  async #create(
    role: { path: string; root?: boolean },
    expected: number,
    key: string
  ): Promise<Sink> {
    const { path } = role
    const { decrypt } = this.#hooks
    let out: Out
    if (role.root && decrypt) {
      const probe = probeOut(
        decrypt.mode === 'require'
          ? 0
          : Math.min(ENVELOPE_PROBE_BYTES, expected),
        (head) => this.#choose(decrypt, head, path)
      )
      this.#probe = probe
      out = probe
    } else {
      out = await fileOut(path)
    }
    const sink = { out, path, written: 0, expected, key }
    this.#open.add(sink)
    this.files++
    return sink
  }

  /** Where a root file goes, from its first bytes: a decryption or `path`. */
  async #choose(
    decrypt: DecryptRoot,
    head: Uint8Array,
    path: string
  ): Promise<Out> {
    if (decrypt.mode === 'require' || (await isEnvelope(head))) {
      const { out, decrypting } = decryptOut(decrypt)
      this.decrypting = decrypting
      decrypting.catch(() => {
        if (this.#failed) return
        this.decryptFailedFirst = true
        this.#hooks.stop()
      })
      return out
    }
    await this.#hooks.claim('file')
    return await fileOut(path)
  }

  /** Append bytes to a file, refusing more than its UnixFS size. */
  async #write(sink: Sink, bytes: Uint8Array): Promise<void> {
    sink.written += bytes.length
    if (sink.written > sink.expected) {
      throw invalid(`${named(sink)} is larger than its UnixFS size.`)
    }
    await sink.out.write(bytes)
  }

  /** Close a finished file and check its size. */
  async #close(sink: Sink): Promise<void> {
    // Checked before the close, which ends a decryption's stream.
    if (sink.written !== sink.expected) {
      throw invalid(
        `${named(sink)} has ${sink.written} bytes, but its UnixFS size is ${sink.expected}.`
      )
    }
    this.#open.delete(sink)
    await sink.out.close()
    this.bytes += sink.written
    if (
      this.#reuse &&
      sink.out.onDisk &&
      sink.key &&
      !this.#files.has(sink.key)
    ) {
      this.#files.set(sink.key, { path: sink.path, size: sink.written })
    }
  }
}
