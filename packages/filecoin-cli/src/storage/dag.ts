import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, open, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import {
  ENVELOPE_PROBE_BYTES,
  isEnvelope,
} from '@filecoin-project/encryption/envelope'
import {
  type Cid,
  hamtPrefixLength,
  IDENTITY_CODE,
  parseCid,
  RAW_CODEC,
  sameCid,
  type UnixFSDirectoryNode,
  type UnixFSFileNode,
} from '@filecoin-project/unixfs'
import {
  checkCarResponse,
  type DecryptRoot,
  DFS_CAR_ACCEPT,
  type DownloadDagResult,
  decodeNode,
  invalid,
  keyOf,
  readCar,
  type StagedDecryption,
  unsafe,
} from './dag-car.ts'
import { claimOutput, publishStaged, readFully, writeAll } from './files.ts'
import { type FetchContentOptions, fetchContent } from './get.ts'
import { assertBlock, describe } from './pack.ts'
import type { Fetch } from './types.ts'

export {
  type Decrypted,
  type DecryptRoot,
  DFS_CAR_ACCEPT,
  type DownloadDagResult,
  type StagedDecryption,
} from './dag-car.ts'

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
  /** Error for a 404, such as content the provider has not indexed yet. */
  notFound?: FetchContentOptions['notFound']
  /** Decrypt a root file that is an encrypted upload, instead of writing it. */
  decrypt?: DecryptRoot
  fetch?: Fetch
  signal?: AbortSignal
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

/** What {@link DagWalk} calls out to. */
type WalkHooks = {
  /** Check that the output path does not exist before writing a plain root. */
  claim(): Promise<void>
  decrypt?: DecryptRoot | undefined
  /** Called when the decryption fails before the walk does. */
  stop(): void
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
 * The {@link Out} of a root file when `get` probes whether it is an envelope:
 * it holds the first `probe` bytes, or the whole file when it is smaller, then
 * lets `choose` pick where the file goes from those bytes, and passes them on.
 */
function probeOut(
  probe: number,
  choose: (head: Uint8Array) => Promise<Out>
): Out {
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
 * Only CARv1 is read. A header over {@link DEFAULT_MAX_HEADER_BYTES} or a
 * section over {@link DEFAULT_MAX_SECTION_BYTES} fails with
 * `verification_failed` before its bytes are read in full.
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
  const claim = async () => {
    await claimOutput(output, options.output)
    if (decrypt) await prepare()
  }
  if (!decrypt) await claim()
  const root = parseCid(options.rootCid)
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

  const walk = new DagWalk(root, tmp, reuse, {
    claim,
    decrypt,
    // Stop the download as soon as the decryption fails.
    stop: () => stop.abort(),
  })
  try {
    // Create the staging directory inside try so any mkdir error aborts the fetch.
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
    await walk.end()
    if (walk.decrypting) {
      // The CAR has ended and every block checked out: only now does the
      // decrypted output move into place.
      const staged = await walk.decrypting
      return { ...(await staged.publish()), url, encrypted: true }
    }
    if (!prepared) throw new Error('The walk ended without decrypting.')
    options.signal?.throwIfAborted()
    await publishStaged(tmp, output, {
      kind: walk.kind,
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
  } catch (error) {
    await walk.abort(error)
    stop.abort()
    if (prepared) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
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

/** Maximum raw blocks verified or written concurrently during {@link downloadDag}. */
const VERIFY_CONCURRENCY = 8

/** Maximum single-block raw files written concurrently during {@link downloadDag}. */
const SMALL_FILE_CONCURRENCY = 16

/** Maximum raw block bytes queued for concurrent verification. */
const VERIFY_MAX_BYTES = 8 * 1024 * 1024

/** A raw leaf queued for concurrent verification (and parallel file write for single-block files). */
type PendingRaw =
  | {
      kind: 'chunk'
      role: { kind: 'chunk'; sink: Sink }
      cid: Cid
      bytes: Uint8Array
      verified: Promise<void>
    }
  | {
      kind: 'file'
      path: string
      cid: Cid
      length: number
      key: string
      done: Promise<void>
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
  #failed = false
  readonly #reuse: boolean
  /** Raw blocks by key: where their bytes were written. */
  readonly #spans = new Map<string, Span>()
  /** Dag-pb nodes by key: their checked bytes. */
  readonly #nodes = new Map<string, Uint8Array>()
  /** Finished whole files by the key of their root block. */
  readonly #files = new Map<string, { path: string; size: number }>()
  /** Bounded ordered queue of raw leaves verifying (and small files writing) concurrently. */
  readonly #pending: PendingRaw[] = []
  readonly #pendingPaths = new Set<string>()
  #pendingBytes = 0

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
      await this.#flushPending()
      if (frame) {
        throw invalid(
          `Expected block ${describe(frame.cid)}, got ${describe(cid)}.`
        )
      }
      throw invalid(
        `Unexpected block ${describe(cid)} after the end of the DAG.`
      )
    }
    this.#stack.pop()
    if (cid.code === RAW_CODEC) {
      if (frame.role.kind === 'chunk') {
        const verified = assertBlock(cid, bytes)
        verified.catch(() => undefined)
        this.#pending.push({
          kind: 'chunk',
          role: frame.role,
          cid,
          bytes,
          verified,
        })
        this.#pendingBytes += bytes.length
        while (
          this.#pending.length >= VERIFY_CONCURRENCY ||
          this.#pendingBytes >= VERIFY_MAX_BYTES
        ) {
          await this.#flushOne()
        }
        return
      }
      if (frame.role.kind === 'entry' && !frame.role.root) {
        const path = frame.role.path
        if (this.#pendingPaths.has(path)) {
          await this.#flushPending()
        }
        const key = this.#reuse ? keyOf(cid) : ''
        const done = (async () => {
          await assertBlock(cid, bytes)
          const handle = await open(path, 'wx')
          try {
            await writeAll(handle, bytes)
          } finally {
            await handle.close()
          }
        })()
        done.catch(() => undefined)
        this.#pendingPaths.add(path)
        this.#pending.push({
          kind: 'file',
          path,
          cid,
          length: bytes.length,
          key,
          done,
        })
        this.#pendingBytes += bytes.length
        while (
          this.#pending.length >= SMALL_FILE_CONCURRENCY ||
          this.#pendingBytes >= VERIFY_MAX_BYTES
        ) {
          await this.#flushOne()
        }
        return
      }
    }
    await this.#flushPending()
    await assertBlock(cid, bytes)
    await this.#visit(frame.role, cid, bytes)
  }

  /** Finish the walk; fails if the stream ended before the DAG did. */
  async end(): Promise<void> {
    await this.#flushPending()
    for (;;) {
      await this.#settle()
      const frame = this.#stack.at(-1) as { cid: Cid; role: Role } | undefined
      if (!frame) return
      if (await this.#rebuild(frame)) continue
      throw invalid(`The CAR ended before block ${describe(frame.cid)}.`)
    }
  }

  /** Drain the oldest pending raw block, verifying it before writing or recording it. */
  async #flushOne(): Promise<void> {
    const item = this.#pending.shift()
    if (!item) return
    if (item.kind === 'chunk') {
      this.#pendingBytes -= item.bytes.length
      await item.verified
      const key = this.#reuse ? keyOf(item.cid) : ''
      await this.#visitRaw(item.role, item.cid, item.bytes, key)
      return
    }
    this.#pendingBytes -= item.length
    this.#pendingPaths.delete(item.path)
    await item.done
    this.files++
    this.bytes += item.length
    if (this.#reuse) {
      if (!this.#spans.has(item.key)) {
        this.#spans.set(item.key, {
          out: {
            onDisk: true,
            write: () => Promise.resolve(),
            close: () => Promise.resolve(),
            abort: () => Promise.resolve(),
            read: (offset, length) => readAt(item.path, offset, length),
          },
          offset: 0,
          length: item.length,
        })
      }
      if (!this.#files.has(item.key)) {
        this.#files.set(item.key, { path: item.path, size: item.length })
      }
    }
  }

  /** Drain every pending raw block in arrival order. */
  async #flushPending(): Promise<void> {
    while (this.#pending.length > 0) {
      await this.#flushOne()
    }
  }

  /**
   * Rebuild the block on top of the stack from the output, if the walk
   * already wrote it. Returns whether it did.
   */
  async #rebuild(frame: { cid: Cid; role: Role }): Promise<boolean> {
    if (!this.#reuse) return false
    await this.#flushPending()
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
    const pending = this.#pending.splice(0)
    this.#pendingPaths.clear()
    this.#pendingBytes = 0
    await Promise.all([
      ...pending.map((item) =>
        (item.kind === 'chunk' ? item.verified : item.done).catch(
          () => undefined
        )
      ),
      ...[...this.#open].map((sink) => sink.out.abort(reason)),
    ])
    this.#open.clear()
  }

  /**
   * Run the frames that need no block: close finished files, and read
   * identity blocks, whose bytes are in their CID.
   */
  async #settle(): Promise<void> {
    for (let frame = this.#stack.at(-1); frame; frame = this.#stack.at(-1)) {
      if ('close' in frame) {
        await this.#flushPending()
        this.#stack.pop()
        await this.#close(frame.close)
      } else if (frame.cid.multihash.code === IDENTITY_CODE) {
        await this.#flushPending()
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
      await this.#visitRaw(role, cid, bytes, key)
      return
    }
    const node = decodeNode(cid, bytes)
    if (this.#reuse && !this.#nodes.has(key)) this.#nodes.set(key, bytes)

    if (node.kind === 'file') {
      await this.#visitFile(role, cid, node, key)
      return
    }
    if (role.kind === 'chunk') {
      throw invalid(`File chunk ${describe(cid)} is a ${node.kind}.`)
    }
    if (node.kind === 'symlink') {
      throw unsafe(`Refusing to write the symlink ${describe(cid)}.`)
    }
    if (node.fanout === undefined) {
      await this.#visitDir(role, cid, node)
      return
    }
    await this.#visitShard(role, node, node.fanout)
  }

  /** Extract a raw leaf block into an open file chunk or a single-block file. */
  async #visitRaw(
    role: Role,
    cid: Cid,
    bytes: Uint8Array,
    key: string
  ): Promise<void> {
    if (role.kind === 'shard') {
      throw invalid(`Shard ${describe(cid)} is a raw block.`)
    }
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
  }

  /** Extract a dag-pb UnixFS file node and push its child chunks onto the stack. */
  async #visitFile(
    role: Role,
    cid: Cid,
    node: UnixFSFileNode,
    key: string
  ): Promise<void> {
    if (role.kind === 'shard') {
      throw invalid(`Shard ${describe(cid)} is a file.`)
    }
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
  }

  /** Create a plain UnixFS directory and push its child entries onto the stack. */
  async #visitDir(
    role: Exclude<Role, { kind: 'chunk' }>,
    cid: Cid,
    node: UnixFSDirectoryNode
  ): Promise<void> {
    if (role.kind === 'shard') {
      throw invalid(`Shard ${describe(cid)} is a directory.`)
    }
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
  }

  /** Extract a HAMT-sharded directory node and push its sub-shards and entries. */
  async #visitShard(
    role: Exclude<Role, { kind: 'chunk' }>,
    node: UnixFSDirectoryNode,
    fanout: number
  ): Promise<void> {
    if (role.kind === 'entry') {
      await this.#found(role, 'folder')
      await mkdir(role.path, { recursive: true })
    }
    // Each link name starts with its bucket index in hex; a name of only
    // the index is a sub-shard of the same directory.
    const pad = hamtPrefixLength(fanout)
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
    if (decrypt?.mode === 'strict') {
      throw invalid('The encrypted upload is a folder, not one encrypted file.')
    }
    await this.#hooks.claim()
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
      if (decrypt.mode === 'strict') {
        out = this.#startDecrypt(decrypt)
      } else {
        out = probeOut(
          Math.min(ENVELOPE_PROBE_BYTES, expected),
          async (head) => {
            if (await isEnvelope(head)) return this.#startDecrypt(decrypt)
            await this.#hooks.claim()
            return await fileOut(path)
          }
        )
      }
    } else {
      out = await fileOut(path)
    }
    const sink = { out, path, written: 0, expected, key }
    this.#open.add(sink)
    this.files++
    return sink
  }

  /** Start streaming the root file's bytes into `decrypt`. */
  #startDecrypt(decrypt: DecryptRoot): Out {
    const { out, decrypting } = decryptOut(decrypt)
    this.decrypting = decrypting
    decrypting.catch(() => {
      if (this.#failed) return
      this.decryptFailedFirst = true
      this.#hooks.stop()
    })
    return out
  }

  /** Append bytes to a file, refusing more than its UnixFS size. */
  async #write(sink: Sink, bytes: Uint8Array): Promise<void> {
    sink.written += bytes.length
    if (sink.written > sink.expected) {
      throw invalid(`${sink.path} is larger than its UnixFS size.`)
    }
    await sink.out.write(bytes)
  }

  /** Close a finished file and check its size. */
  async #close(sink: Sink): Promise<void> {
    // Checked before the close, which ends a decryption's stream.
    if (sink.written !== sink.expected) {
      throw invalid(
        `${sink.path} has ${sink.written} bytes, but its UnixFS size is ${sink.expected}.`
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
