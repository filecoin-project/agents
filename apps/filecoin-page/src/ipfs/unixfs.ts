/**
 * UnixFS over a {@link Retrieval}: resolve a path, list a directory, and
 * read a byte range of a file. Every walk is depth-first and sets the
 * retrieval's plan before each block it asks for, so a CAR-capable provider
 * answers the whole walk with one stream.
 *
 * @see https://specs.ipfs.tech/unixfs/
 * @module
 */

import { decode as decodePb, type PBLink } from '@ipld/dag-pb'
import { murmur3128 } from '@multiformats/murmur3'
import { UnixFS } from 'ipfs-unixfs'
import type { CID } from 'multiformats/cid'
import { RetrievalError } from './errors.ts'
import { DAG_PB, READ_AHEAD, type Retrieval } from './network.ts'

/** A file: a raw leaf, a dag-pb file node, or a block of another codec served as bytes. */
export interface FileNode {
  kind: 'file'
  cid: CID
  /** The file's size in bytes. */
  size: number
  /** The bytes the node itself holds: all of a leaf, usually none of a node with links. */
  data: Uint8Array
  /** The children, each with the bytes of file it covers. */
  links: readonly { cid: CID; size: number }[]
}

/** A directory, plain or HAMT-sharded. */
export interface DirectoryNode {
  kind: 'directory'
  cid: CID
  links: readonly PBLink[]
  /** For a HAMT shard, the number of slots: a power of two. */
  fanout: number | undefined
}

/** Any node a path can end at. */
export type Node = FileNode | DirectoryNode

/** One entry of a directory. */
export interface DirectoryLink {
  name: string
  cid: CID
  /** The size of the entry's whole DAG, as the link records it. */
  tsize: number
}

const unsupported = (what: string): RetrievalError =>
  new RetrievalError('unsupported', `This gateway cannot read ${what}`)

/**
 * Decode a block as a UnixFS node. A block of a codec other than dag-pb is a
 * file of its own bytes.
 *
 * @param cid - The block's CID.
 * @param bytes - The verified block.
 * @throws {RetrievalError} `unsupported` for a symlink or a dag-pb node that is not UnixFS.
 */
export function decodeNode(cid: CID, bytes: Uint8Array): Node {
  if (cid.code !== DAG_PB)
    return { kind: 'file', cid, size: bytes.length, data: bytes, links: [] }
  let unixfs: UnixFS
  let links: PBLink[]
  let data: Uint8Array
  try {
    const node = decodePb(bytes)
    if (node.Data == null) throw new Error('no data')
    data = node.Data
    unixfs = UnixFS.unmarshal(data)
    links = node.Links
  } catch {
    throw unsupported('a dag-pb node that is not UnixFS')
  }
  if (unixfs.type === 'directory')
    return { kind: 'directory', cid, links, fanout: undefined }
  if (unixfs.type === 'hamt-sharded-directory') {
    const fanout = Number(unixfs.fanout ?? 256n)
    // A fanout of 1 would use no bits of the hash at each level, so a lookup would never end.
    if (
      !Number.isInteger(Math.log2(fanout)) ||
      fanout < 2 ||
      fanout > MAX_FANOUT
    )
      throw unsupported('a HAMT directory with this fanout')
    let hashType: bigint | undefined
    try {
      hashType = varintField(data, HASH_TYPE_FIELD)
    } catch {
      throw unsupported('a HAMT directory with fields that do not decode')
    }
    if (hashType != null && hashType !== MURMUR3_X64_64)
      throw unsupported('a HAMT directory with this hash')
    return { kind: 'directory', cid, links, fanout }
  }
  if (unixfs.type === 'file' || unixfs.type === 'raw') {
    const own = unixfs.data ?? new Uint8Array(0)
    if (links.length !== unixfs.blockSizes.length)
      throw unsupported('a file whose links and block sizes differ')
    // The size the node states has to be the size its parts add up to. Every offset is
    // computed from the parts, and a reader that trusts the stated size would disagree.
    const computed = unixfs.fileSize()
    let stated: bigint | undefined
    try {
      stated = varintField(data, FILE_SIZE_FIELD)
    } catch {
      throw unsupported('a file with fields that do not decode')
    }
    // A size that is not written is 0, as the format reads a missing field.
    if ((stated ?? 0n) !== computed)
      throw unsupported('a file whose size and block sizes differ')
    return {
      kind: 'file',
      cid,
      size: safeSize(computed),
      data: own,
      links: links.map((link, index) => ({
        cid: link.Hash,
        size: safeSize(unixfs.blockSizes[index] ?? 0n),
      })),
    }
  }
  throw unsupported(`a UnixFS ${unixfs.type}`)
}

/**
 * A size as a number. A size past `Number.MAX_SAFE_INTEGER` would lose its
 * last digits, and every offset computed from it would be wrong.
 *
 * @throws {RetrievalError} `unsupported` for a size no number holds exactly.
 */
function safeSize(size: bigint): number {
  if (size > BigInt(Number.MAX_SAFE_INTEGER))
    throw unsupported('a file this large')
  return Number(size)
}

/** The largest HAMT fanout accepted. Writers use 256. */
const MAX_FANOUT = 1024
/** The multihash code of murmur3-x64-64, the only HAMT hash UnixFS defines. */
const MURMUR3_X64_64 = 0x22n
/** The number of the `filesize` field in the UnixFS `Data` message. */
const FILE_SIZE_FIELD = 3
/** The number of the `hashType` field in the UnixFS `Data` message. */
const HASH_TYPE_FIELD = 5

/**
 * The value of a varint field of a protobuf message, or `undefined` when
 * the message has no such field. `ipfs-unixfs` does not keep `hashType`
 * when it decodes a node, so it is read here. A varint holds up to 64 bits,
 * so the value is a `bigint`.
 *
 * @see https://protobuf.dev/programming-guides/encoding/
 *
 * @param message - The encoded message.
 * @param field - The field's number.
 * @throws {Error} When the message does not decode.
 */
function varintField(message: Uint8Array, field: number): bigint | undefined {
  let at = 0
  let found: bigint | undefined
  const varint = (): bigint => {
    let value = 0n
    // 10 bytes hold 64 bits.
    for (let index = 0; index < 10; index++) {
      const byte = message[at++]
      if (byte == null) break
      value |= BigInt(byte & 0x7f) << BigInt(7 * index)
      if ((byte & 0x80) === 0) return value
    }
    throw new Error('Not a varint')
  }
  while (at < message.length) {
    const tag = varint()
    const wire = Number(tag & 7n)
    if (wire === 0) {
      const value = varint()
      // A field that is written twice has its last value.
      if (tag >> 3n === BigInt(field)) found = value
    } else if (wire === 2) {
      // The length is read first: it moves `at` itself.
      const length = Number(varint())
      at += length
    } else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else throw new Error('Unknown wire type')
    if (at > message.length) throw new Error('A field runs past the end')
  }
  return found
}

/** Hex digits of a HAMT link name's slot prefix. */
const prefixLength = (fanout: number): number =>
  (fanout - 1).toString(16).length

/**
 * The slot of a name at one level of a HAMT: the next `log2(fanout)` bits of
 * the first 8 bytes of its murmur3-x64-128 hash, most significant bit first.
 *
 * @see https://specs.ipfs.tech/unixfs/#hamt-structure-and-parameters
 */
function hamtSlot(hash: Uint8Array, level: number, fanout: number): number {
  const bits = Math.log2(fanout)
  let value = 0
  for (let bit = level * bits; bit < (level + 1) * bits; bit++) {
    if (bit >= 64) throw unsupported('a HAMT directory this deep')
    value =
      value * 2 + ((((hash[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) as number)
  }
  return value
}

/**
 * The CID of a directory's entry, or `undefined` when it has none of that
 * name. A HAMT lookup fetches only the shards on the name's path.
 *
 * @param retrieval - The request's blocks.
 * @param directory - The directory.
 * @param name - The entry's name.
 */
export async function lookup(
  retrieval: Retrieval,
  directory: DirectoryNode,
  name: string
): Promise<CID | undefined> {
  if (directory.fanout == null)
    return directory.links.find((link) => link.Name === name)?.Hash
  const digest = await murmur3128.digest(new TextEncoder().encode(name))
  const hash = digest.digest.subarray(0, 8)
  let shard = directory
  for (let level = 0; ; level++) {
    const fanout = shard.fanout as number
    const prefix = hamtSlot(hash, level, fanout)
      .toString(16)
      .toUpperCase()
      .padStart(prefixLength(fanout), '0')
    const entry = shard.links.find((link) => link.Name === prefix + name)
    if (entry != null) return entry.Hash
    const child = shard.links.find((link) => link.Name === prefix)
    if (child == null) return undefined
    const node = decodeNode(child.Hash, await retrieval.get(child.Hash))
    if (node.kind !== 'directory' || node.fanout == null)
      throw unsupported('a HAMT directory with a malformed shard')
    shard = node
  }
}

/** What a listing may still read. One budget covers every directory of a listing. */
export interface ListBudget {
  /** Entries the listing may still return. */
  entries: number
  /** HAMT shards the listing may still fetch. */
  shards: number
  /** Set when a directory had more than the budget allowed. */
  truncated: boolean
}

/**
 * The entries of a directory, sorted by name. A HAMT directory costs one
 * block per shard, which a CAR-capable provider sends in one response. The
 * walk stops when the budget runs out and marks it truncated, so a crafted
 * HAMT cannot make a listing fetch without end.
 *
 * @param retrieval - The request's blocks.
 * @param directory - The directory.
 * @param budget - What the listing may still read. The entries returned and the shards fetched are taken off it.
 */
export async function entries(
  retrieval: Retrieval,
  directory: DirectoryNode,
  budget: ListBudget = {
    entries: Number.POSITIVE_INFINITY,
    shards: Number.POSITIVE_INFINITY,
    truncated: false,
  }
): Promise<DirectoryLink[]> {
  const out: DirectoryLink[] = []
  const visit = async (shard: DirectoryNode): Promise<void> => {
    const skip = shard.fanout == null ? 0 : prefixLength(shard.fanout)
    for (const link of shard.links) {
      if (budget.truncated) return
      const name = link.Name ?? ''
      const inner = shard.fanout != null && name.length === skip
      if (inner ? budget.shards <= 0 : budget.entries <= 0) {
        budget.truncated = true
        return
      }
      if (inner) {
        budget.shards--
        retrieval.plan = { cid: directory.cid, path: [], scope: 'entity' }
        const node = decodeNode(link.Hash, await retrieval.get(link.Hash))
        if (node.kind !== 'directory' || node.fanout == null)
          throw unsupported('a HAMT directory with a malformed shard')
        await visit(node)
      } else {
        // A link name is one path segment. UnixFS allows none that is empty, a dot segment, or
        // holds a slash, and a listing with one would build a path that names something else.
        const own = name.slice(skip)
        if (own === '' || own === '.' || own === '..' || own.includes('/'))
          continue
        budget.entries--
        out.push({
          name: name.slice(skip),
          cid: link.Hash,
          tsize: link.Tsize ?? 0,
        })
      }
    }
  }
  await visit(directory)
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** What the last block of a path resolution should arrive with. */
export interface ResolveOptions {
  /** `block` for metadata only. `entity` when the file's bytes are read next. */
  scope: 'block' | 'entity'
  /** With `entity`, the byte range read next. */
  bytes?: readonly [number, number | undefined] | undefined
}

/**
 * Walk a path from a root to the node it names.
 *
 * @param retrieval - The request's blocks.
 * @param root - The root CID.
 * @param segments - The decoded path segments.
 * @param options - What the last block should arrive with, so one CAR covers the walk and the read after it.
 * @throws {RetrievalError} `not-found` when a segment names nothing, or a file is in the middle of the path.
 */
export async function resolve(
  retrieval: Retrieval,
  root: CID,
  segments: readonly string[],
  options: ResolveOptions
): Promise<Node> {
  let cid = root
  for (let index = 0; ; index++) {
    retrieval.plan = {
      cid,
      path: segments.slice(index),
      scope: options.scope,
      bytes: options.bytes,
    }
    const node = decodeNode(cid, await retrieval.get(cid))
    if (index === segments.length) return node
    const name = segments[index] as string
    const next =
      node.kind === 'directory'
        ? await lookup(retrieval, node, name)
        : undefined
    if (next == null)
      throw new RetrievalError(
        'not-found',
        'The path names nothing under this CID'
      )
    cid = next
  }
}

/**
 * The bytes of a file from `start` up to `end`, in order. The generator
 * fetches only the blocks that overlap the range, and no block before the
 * consumer asks for it.
 *
 * @param retrieval - The request's blocks.
 * @param file - The file's root node.
 * @param start - The first byte.
 * @param end - One past the last byte.
 * @throws {RetrievalError} `unsupported` when a child is not the size its parent records.
 */
export async function* readFile(
  retrieval: Retrieval,
  file: FileNode,
  start = 0,
  end = file.size
): AsyncGenerator<Uint8Array, void, undefined> {
  /** Yield the part of `node`, which starts at byte `base` of the file, that overlaps the range. */
  async function* walk(
    node: FileNode,
    base: number
  ): AsyncGenerator<Uint8Array> {
    if (node.data.length > 0) {
      const from = Math.max(start - base, 0)
      const to = Math.min(end - base, node.data.length)
      if (to > from) yield node.data.subarray(from, to)
    }
    let position = base + node.data.length
    const wanted: { cid: CID; size: number; at: number }[] = []
    for (const link of node.links) {
      if (position + link.size > start && position < end)
        wanted.push({ cid: link.cid, size: link.size, at: position })
      position += link.size
    }
    for (const [index, link] of wanted.entries()) {
      // Only the blocks read-ahead can start now: copying the rest for every link would cost N² for N links.
      retrieval.hint(
        wanted.slice(index + 1, index + 1 + READ_AHEAD).map((next) => next.cid)
      )
      retrieval.plan = {
        cid: file.cid,
        path: [],
        scope: 'entity',
        bytes: [Math.max(start, link.at), end - 1],
      }
      const child = decodeNode(link.cid, await retrieval.get(link.cid))
      if (child.kind !== 'file' || child.size !== link.size)
        throw unsupported(
          'a file whose block is not the size its parent records'
        )
      yield* walk(child, link.at)
    }
  }
  if (end > start) yield* walk(file, 0)
}
