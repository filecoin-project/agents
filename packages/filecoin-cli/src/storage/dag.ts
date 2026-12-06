import { constants } from 'node:fs'
import {
  copyFile,
  type FileHandle,
  mkdir,
  open,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import {
  CarError,
  DEFAULT_MAX_HEADER_BYTES,
  DEFAULT_MAX_SECTION_BYTES,
  openCar,
} from '@filecoin-project/car'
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
import { fetchContent, outputExists } from './get.ts'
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
  notFound?: () => CliError
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

/** Result of {@link downloadDag}. */
export type DownloadDagResult = {
  /** `folder` when the root is a UnixFS directory, else `file`. */
  kind: 'file' | 'folder'
  /** Bytes written to `output`: the sum of the extracted files' sizes. */
  size: number
  files: number
  /** URL the CAR came from, after redirects. */
  url: string
}

/** A file being written, fed by its blocks in order. */
type Sink = {
  handle: FileHandle
  path: string
  written: number
  expected: number
  /** Key of the file's root block, for a whole file that repeats later. */
  key?: string
}

/** Where the bytes of a raw block were written. */
type Span = { path: string; offset: number; length: number }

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

/** Read `span.length` bytes at `span.offset` from a file already written. */
async function readSpan(span: Span): Promise<Uint8Array> {
  const handle = await open(span.path, 'r')
  try {
    const bytes = new Uint8Array(span.length)
    let read = 0
    while (read < span.length) {
      const { bytesRead } = await handle.read(
        bytes,
        read,
        span.length - read,
        span.offset + read
      )
      if (bytesRead === 0)
        throw new Error(`${span.path} is shorter than written.`)
      read += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

/** A `verification_failed` error. */
function invalid(message: string): CliError {
  return new CliError({ code: ErrorCodes.verificationFailed, message })
}

/** A CARv1 stream read one section at a time; see {@link readCar}. */
type CarStream = {
  /** The first root in the header, the only one `get` checks. */
  root: Cid | undefined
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
    next: () => wrap(() => reader.next()),
  }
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
 * written into `<output>.filecoin-partial`, then renamed into place.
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
  const output = resolve(options.output)
  const existing = await stat(output).catch(() => undefined)
  if (existing && !(options.overwrite && existing.isFile())) {
    throw outputExists(options.output)
  }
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
  const reuse = !/dups=y/.test(type)

  const tmp = `${output}.filecoin-partial`
  await rm(tmp, { recursive: true, force: true })
  await mkdir(dirname(output), { recursive: true })
  const walk = new DagWalk(root, tmp, reuse, (kind) => {
    if (kind === 'folder' && existing) throw outputExists(options.output)
  })
  try {
    const car = await readCar(response.body as AsyncIterable<Uint8Array>, url)
    if (car.root && !sameCid(root, car.root)) {
      throw invalid(
        `CAR root is ${describe(car.root)}, expected ${describe(root)}.`
      )
    }
    for (let block = await car.next(); block; block = await car.next()) {
      await walk.next(block.cid, block.bytes)
    }
    await walk.end()
    if (existing) await rm(output, { force: true })
    await rename(tmp, output)
    return { kind: walk.kind, size: walk.bytes, files: walk.files, url }
  } catch (error) {
    await walk.abort()
    stop.abort()
    await rm(tmp, { recursive: true, force: true })
    throw error
  }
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
  readonly #target: string
  readonly #stack: Frame[]
  readonly #open = new Set<Sink>()
  readonly #onRoot: (kind: 'file' | 'folder') => void
  readonly #reuse: boolean
  /** Raw blocks by key: where their bytes were written. */
  readonly #spans = new Map<string, Span>()
  /** Dag-pb nodes by key: their checked bytes. */
  readonly #nodes = new Map<string, Uint8Array>()
  /** Finished whole files by the key of their root block. */
  readonly #files = new Map<string, { path: string; size: number }>()

  /** Start a walk that extracts `root` to `target`. */
  constructor(
    root: Cid,
    target: string,
    reuse: boolean,
    onRoot: (kind: 'file' | 'folder') => void
  ) {
    this.#target = target
    this.#reuse = reuse
    this.#onRoot = onRoot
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
      throw invalid(
        frame
          ? `Expected block ${describe(frame.cid)}, got ${describe(cid)}.`
          : `Unexpected block ${describe(cid)} after the end of the DAG.`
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
    const node = span ? await readSpan(span) : this.#nodes.get(key)
    if (!node) return false
    this.#stack.pop()
    await this.#visit(role, frame.cid, node)
    return true
  }

  /** Close any file left open by a failed walk. */
  async abort(): Promise<void> {
    await Promise.all([...this.#open].map((sink) => sink.handle.close()))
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
        this.#found(role, 'file')
        sink = await this.#create(role.path, bytes.length, key)
      }
      if (this.#reuse && !this.#spans.has(key)) {
        this.#spans.set(key, {
          path: sink.path,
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
        this.#found(role, 'file')
        sink = await this.#create(role.path, node.size, key)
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
      throw unsafe(`Refusing to write the symlink ${describe(cid)}.`)
    }
    if (node.fanout === undefined) {
      if (role.kind === 'shard')
        throw invalid(`Shard ${describe(cid)} is a directory.`)
      this.#found(role, 'folder')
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
      this.#found(role, 'folder')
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

  /** Record the root's kind, the first time an entry is the root. */
  #found(role: Role, kind: 'file' | 'folder'): void {
    if (role.kind === 'entry' && role.root) {
      this.kind = kind
      this.#onRoot(kind)
    }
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

  /** Open a new file of the tree for writing; `key` names its root block. */
  async #create(path: string, expected: number, key: string): Promise<Sink> {
    const handle = await open(path, 'wx')
    const sink = { handle, path, written: 0, expected, key }
    this.#open.add(sink)
    this.files++
    return sink
  }

  /** Append bytes to a file, refusing more than its UnixFS size. */
  async #write(sink: Sink, bytes: Uint8Array): Promise<void> {
    sink.written += bytes.length
    if (sink.written > sink.expected) {
      throw invalid(`${sink.path} is larger than its UnixFS size.`)
    }
    let offset = 0
    while (offset < bytes.length) {
      const { bytesWritten } = await sink.handle.write(bytes, offset)
      offset += bytesWritten
    }
  }

  /** Close a finished file and check its size. */
  async #close(sink: Sink): Promise<void> {
    this.#open.delete(sink)
    await sink.handle.close()
    if (sink.written !== sink.expected) {
      throw invalid(
        `${sink.path} has ${sink.written} bytes, but its UnixFS size is ${sink.expected}.`
      )
    }
    this.bytes += sink.written
    if (this.#reuse && sink.key && !this.#files.has(sink.key)) {
      this.#files.set(sink.key, { path: sink.path, size: sink.written })
    }
  }
}
