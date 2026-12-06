/**
 * UnixFS reader and exporter over any {@link ReadableBlockstore}: decode
 * verified blocks into validated file or directory nodes, look up entries in
 * flat or HAMT-sharded directories, list directories with optional shard and
 * entry budgets, resolve paths, and stream byte ranges from files.
 *
 * @see https://specs.ipfs.tech/unixfs/
 * @module
 */

import { type Cid, DAG_PB_CODEC, RAW_CODEC } from './cid.ts'
import { decodeDagPb, type PBLink } from './dag-pb.ts'
import { UnixFSError } from './errors.ts'
import {
  hamtPrefix,
  hamtPrefixLength,
  hamtSlotFromHash,
  MAX_HAMT_FANOUT,
} from './hamt.ts'
import { murmur3X6464 } from './murmur3.ts'
import {
  computedFileSize,
  decodeUnixfs,
  HAMT_HASH_MURMUR3_X64_64,
  type UnixFSData,
} from './unixfs.ts'
import { encodeUtf8 } from './wire.ts'

/** Minimal blockstore reader accepted by the UnixFS exporter. */
export interface ReadableBlockstore {
  /** Return the verified bytes for `cid`. */
  get(cid: Cid): Uint8Array | Promise<Uint8Array>
}

/** One child block referenced by a {@link UnixFSFileNode}. */
export interface UnixFSFileLink {
  /** Child block CID. */
  readonly cid: Cid
  /** Byte length of file data covered by this child. */
  readonly size: number
}

/** A decoded UnixFS file: a raw leaf, a dag-pb file node, or another non-dag-pb block. */
export interface UnixFSFileNode {
  readonly kind: 'file'
  readonly cid: Cid
  /** Total file size in bytes covered by this node. */
  readonly size: number
  /** Inline bytes held directly in this node. */
  readonly data: Uint8Array
  /** Child file blocks, each with the byte length of file it covers. */
  readonly links: readonly UnixFSFileLink[]
}

/** A decoded UnixFS directory, plain or HAMT-sharded. */
export interface UnixFSDirectoryNode {
  readonly kind: 'directory'
  readonly cid: Cid
  /** Raw DAG-PB links of this directory or HAMT shard. */
  readonly links: readonly PBLink[]
  /** For a HAMT shard, the number of slots (a power of two in `[2, MAX_HAMT_FANOUT]`). */
  readonly fanout: number | undefined
}

/** A decoded UnixFS symlink node. */
export interface UnixFSSymlinkNode {
  readonly kind: 'symlink'
  readonly cid: Cid
  /** Raw symlink target bytes from the UnixFS `Data` field. */
  readonly target: Uint8Array
}

/** Any UnixFS node returned by {@link decodeUnixfsNode} or {@link resolveUnixfs}. */
export type UnixFSNode =
  | UnixFSFileNode
  | UnixFSDirectoryNode
  | UnixFSSymlinkNode

/** One named entry inside a UnixFS directory. */
export interface UnixFSDirectoryEntry {
  /** Entry name (a single path segment with any HAMT prefix removed). */
  readonly name: string
  /** Target CID of the entry. */
  readonly cid: Cid
  /** Cumulative DAG size recorded on the link (`tsize`), or `0` when omitted. */
  readonly tsize: number
}

/** Shared limits for listing one or more directories without unbounded HAMT walks. */
export interface ListDirectoryBudget {
  /** Entries the listing may still return. */
  entries: number
  /** HAMT shards the listing may still fetch. */
  shards: number
  /** Set to `true` when the walk stops because a budget reached zero. */
  truncated: boolean
}

/** Options for {@link listDirectory}. */
export interface ListDirectoryOptions {
  /** Shared entry and HAMT-shard budget mutated as the listing progresses. */
  budget?: ListDirectoryBudget | undefined
  /** Optional hook called right before fetching a HAMT sub-shard block. */
  beforeShard?:
    | ((shardCid: Cid, rootDirectory: UnixFSDirectoryNode) => void)
    | undefined
}

/** Options for {@link resolveUnixfs}. */
export interface ResolveUnixFSOptions {
  /** Optional hook called right before fetching each block along the path. */
  beforeBlock?:
    | ((cid: Cid, remainingSegments: readonly string[]) => void)
    | undefined
}

/** A child block scheduled to be fetched by {@link readUnixfsFile}. */
export interface UnixFSFileChild {
  /** Child block CID. */
  readonly cid: Cid
  /** Byte length of file data covered by this child. */
  readonly size: number
  /** Zero-based byte offset of this child inside the root file. */
  readonly offset: number
}

/** Options for {@link readUnixfsFile}. */
export interface ReadUnixFSFileOptions {
  /** First byte offset to read (inclusive, defaults to `0`). */
  start?: number | undefined
  /** Last byte offset to read (exclusive, defaults to `file.size`). */
  end?: number | undefined
  /**
   * Maximum number of upcoming sibling CIDs passed to `beforeChild` for
   * read-ahead hints (defaults to `0`).
   */
  readAhead?: number | undefined
  /** Optional hook called right before fetching each child block. */
  beforeChild?:
    | ((child: UnixFSFileChild, upcoming: readonly Cid[]) => void)
    | undefined
}

const EMPTY_BYTES = new Uint8Array(0)

/** Convert a bigint byte size to a safe JS integer or throw `overflow`. */
function safeSize(size: bigint): number {
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UnixFSError(
      'overflow',
      'UnixFS file size is too large for safe integer offsets'
    )
  }
  return Number(size)
}

/**
 * Decode a verified block as a {@link UnixFSNode}.
 *
 * Accepts only `raw` (`0x55`) and `dag-pb` (`0x70`) blocks. `raw` blocks
 * decode as single-block files of their own bytes. `dag-pb` blocks are
 * strictly decoded and validated: file nodes must have matching
 * `links.length === blockSizes.length` and
 * `(fileSize ?? 0n) === computedFileSize(unixfs)`, and HAMT directories must
 * declare a power-of-two `fanout` in `[2, MAX_HAMT_FANOUT]` and
 * `HAMT_HASH_MURMUR3_X64_64`.
 *
 * @param cid - Block CID.
 * @param bytes - Verified block bytes.
 * @throws {UnixFSError} `invalid-dag-pb`, `invalid-unixfs`, `invalid-hamt`, `overflow`, or `unsupported`.
 */
export function decodeUnixfsNode(cid: Cid, bytes: Uint8Array): UnixFSNode {
  if (cid.code === RAW_CODEC) {
    return { kind: 'file', cid, size: bytes.length, data: bytes, links: [] }
  }
  if (cid.code !== DAG_PB_CODEC) {
    throw new UnixFSError(
      'unsupported',
      `Unsupported codec 0x${cid.code.toString(16)}, not UnixFS`
    )
  }
  let unixfs: UnixFSData
  let links: readonly PBLink[]
  try {
    const node = decodeDagPb(bytes)
    if (node.data == null) throw new Error('missing UnixFS data')
    unixfs = decodeUnixfs(node.data)
    links = node.links
  } catch (error) {
    throw new UnixFSError('invalid-dag-pb', 'DAG-PB block is not UnixFS', {
      cause: error,
    })
  }
  if (unixfs.type === 'directory') {
    return { kind: 'directory', cid, links, fanout: undefined }
  }
  if (unixfs.type === 'hamt-sharded-directory') {
    const fanout = Number(unixfs.fanout ?? 256n)
    // A fanout of 1 would consume zero hash bits per level, so lookup would never terminate.
    if (
      !Number.isInteger(fanout) ||
      fanout < 2 ||
      fanout > MAX_HAMT_FANOUT ||
      (fanout & (fanout - 1)) !== 0
    ) {
      throw new UnixFSError(
        'invalid-hamt',
        `Unsupported HAMT directory fanout ${unixfs.fanout ?? 256n}`
      )
    }
    if (
      unixfs.hashType != null &&
      unixfs.hashType !== HAMT_HASH_MURMUR3_X64_64
    ) {
      throw new UnixFSError(
        'invalid-hamt',
        `Unsupported HAMT directory hash 0x${unixfs.hashType.toString(16)}`
      )
    }
    return { kind: 'directory', cid, links, fanout }
  }
  if (unixfs.type === 'file' || unixfs.type === 'raw') {
    const own = unixfs.data ?? EMPTY_BYTES
    if (links.length !== unixfs.blockSizes.length) {
      throw new UnixFSError(
        'invalid-unixfs',
        `UnixFS file has ${links.length} links, but ${unixfs.blockSizes.length} block sizes`
      )
    }
    const computed = computedFileSize(unixfs)
    if ((unixfs.fileSize ?? 0n) !== computed) {
      throw new UnixFSError(
        'invalid-unixfs',
        `UnixFS file size and block sizes do not match (${unixfs.fileSize ?? 0n} vs ${computed})`
      )
    }
    return {
      kind: 'file',
      cid,
      size: safeSize(computed),
      data: own,
      links: links.map((link, index) => ({
        cid: link.hash,
        size: safeSize(unixfs.blockSizes[index] ?? 0n),
      })),
    }
  }
  if (unixfs.type === 'symlink') {
    return { kind: 'symlink', cid, target: unixfs.data ?? EMPTY_BYTES }
  }
  throw new UnixFSError(
    'unsupported',
    `Unsupported UnixFS node type: ${unixfs.type}`
  )
}

/**
 * Look up a single entry named `name` inside `directory`.
 *
 * For a HAMT-sharded directory, fetches only the shards along `name`'s hash
 * path from `blockstore`.
 *
 * @param blockstore - Block reader used to load HAMT sub-shards.
 * @param directory - Decoded flat or HAMT-sharded directory.
 * @param name - Entry name (single path segment).
 * @throws {UnixFSError} `invalid-hamt` if a HAMT shard is malformed or exceeds 64 hash bits.
 */
export async function lookupDirectory(
  blockstore: ReadableBlockstore,
  directory: UnixFSDirectoryNode,
  name: string
): Promise<Cid | undefined> {
  if (directory.fanout == null) {
    return directory.links.find((link) => link.name === name)?.hash
  }
  const hash = murmur3X6464(encodeUtf8(name))
  let shard = directory
  for (let level = 0; ; level++) {
    const fanout = shard.fanout as number
    const slot = hamtSlotFromHash(hash, level, fanout)
    const prefix = hamtPrefix(slot, fanout)
    const entry = shard.links.find((link) => link.name === prefix + name)
    if (entry != null) return entry.hash
    const child = shard.links.find((link) => link.name === prefix)
    if (child == null) return undefined
    const node = decodeUnixfsNode(child.hash, await blockstore.get(child.hash))
    if (node.kind !== 'directory' || node.fanout == null) {
      throw new UnixFSError('invalid-hamt', 'Malformed HAMT directory shard')
    }
    shard = node
  }
}

/**
 * List the entries of a flat or HAMT-sharded directory, sorted by name.
 *
 * Skips link names that are not a single path segment (`""`, `"."`, `".."`, or
 * containing `"/"`). When `options.budget` is supplied, stops and sets
 * `budget.truncated = true` as soon as the entry or shard allowance runs out.
 *
 * @param blockstore - Block reader used to load HAMT sub-shards.
 * @param directory - Decoded flat or HAMT-sharded directory.
 * @param options - Optional shared budget and pre-shard hook.
 * @throws {UnixFSError} `invalid-hamt` if a HAMT sub-shard is malformed.
 */
export async function listDirectory(
  blockstore: ReadableBlockstore,
  directory: UnixFSDirectoryNode,
  options: ListDirectoryOptions = {}
): Promise<UnixFSDirectoryEntry[]> {
  const budget: ListDirectoryBudget = options.budget ?? {
    entries: Number.POSITIVE_INFINITY,
    shards: Number.POSITIVE_INFINITY,
    truncated: false,
  }
  const { beforeShard } = options
  const out: UnixFSDirectoryEntry[] = []

  const visit = async (shard: UnixFSDirectoryNode): Promise<void> => {
    const skip = shard.fanout == null ? 0 : hamtPrefixLength(shard.fanout)
    for (const link of shard.links) {
      if (budget.truncated) return
      const name = link.name ?? ''
      const inner = shard.fanout != null && name.length === skip
      if (inner ? budget.shards <= 0 : budget.entries <= 0) {
        budget.truncated = true
        return
      }
      if (inner) {
        budget.shards--
        beforeShard?.(link.hash, directory)
        const node = decodeUnixfsNode(
          link.hash,
          await blockstore.get(link.hash)
        )
        if (node.kind !== 'directory' || node.fanout == null) {
          throw new UnixFSError(
            'invalid-hamt',
            'Malformed HAMT directory shard'
          )
        }
        await visit(node)
      } else {
        const own = name.slice(skip)
        if (own === '' || own === '.' || own === '..' || own.includes('/')) {
          continue
        }
        budget.entries--
        out.push({
          name: own,
          cid: link.hash,
          tsize: Number(link.tsize ?? 0n),
        })
      }
    }
  }

  await visit(directory)
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * Walk `segments` starting from `root` and return the decoded target node.
 *
 * @param blockstore - Block reader used to fetch each node along the path.
 * @param root - Root CID.
 * @param segments - Decoded path segments.
 * @param options - Optional pre-block hook.
 * @throws {UnixFSError} `not-found` when a segment does not exist or traverses through a non-directory.
 */
export async function resolveUnixfs(
  blockstore: ReadableBlockstore,
  root: Cid,
  segments: readonly string[],
  options: ResolveUnixFSOptions = {}
): Promise<UnixFSNode> {
  const { beforeBlock } = options
  let cid = root
  for (let index = 0; ; index++) {
    beforeBlock?.(cid, segments.slice(index))
    const node = decodeUnixfsNode(cid, await blockstore.get(cid))
    if (index === segments.length) return node
    const name = segments[index] as string
    const next =
      node.kind === 'directory'
        ? await lookupDirectory(blockstore, node, name)
        : undefined
    if (next == null) {
      throw new UnixFSError(
        'not-found',
        'The path names nothing under this CID'
      )
    }
    cid = next
  }
}

/**
 * Stream the bytes of `file` in `[start, end)` depth-first.
 *
 * Fetches only the blocks overlapping the requested byte range, lazily as the
 * consumer pulls chunks, and verifies that each child node's decoded size
 * matches the size declared by its parent's `blockSizes`.
 *
 * @param blockstore - Block reader used to fetch child file blocks.
 * @param file - Decoded root file node.
 * @param options - Byte range (`start`, `end`) and optional read-ahead/pre-child hook.
 * @throws {UnixFSError} `invalid-unixfs` when a child block's size does not match its parent.
 */
export async function* readUnixfsFile(
  blockstore: ReadableBlockstore,
  file: UnixFSFileNode,
  options: ReadUnixFSFileOptions = {}
): AsyncGenerator<Uint8Array, void, undefined> {
  const start = options.start ?? 0
  const end = options.end ?? file.size
  if (end <= start) return

  const readAhead = options.readAhead ?? 0
  const { beforeChild } = options

  async function* walk(
    node: UnixFSFileNode,
    base: number
  ): AsyncGenerator<Uint8Array> {
    if (node.data.length > 0) {
      const from = Math.max(start - base, 0)
      const to = Math.min(end - base, node.data.length)
      if (to > from) yield node.data.subarray(from, to)
    }
    let position = base + node.data.length
    const wanted: UnixFSFileChild[] = []
    for (const link of node.links) {
      if (link.size > 0 && position + link.size > start && position < end) {
        wanted.push({ cid: link.cid, size: link.size, offset: position })
      }
      position += link.size
    }
    for (let index = 0; index < wanted.length; index++) {
      const link = wanted[index] as UnixFSFileChild
      if (beforeChild != null) {
        const upcoming: Cid[] = []
        if (readAhead > 0) {
          const limit = Math.min(wanted.length, index + 1 + readAhead)
          for (let j = index + 1; j < limit; j++) {
            upcoming.push((wanted[j] as UnixFSFileChild).cid)
          }
        }
        beforeChild(link, upcoming)
      }
      const child = decodeUnixfsNode(link.cid, await blockstore.get(link.cid))
      if (child.kind !== 'file' || child.size !== link.size) {
        throw new UnixFSError(
          'invalid-unixfs',
          'UnixFS file child block size does not match parent blockSizes'
        )
      }
      yield* walk(child, link.offset)
    }
  }

  yield* walk(file, 0)
}
