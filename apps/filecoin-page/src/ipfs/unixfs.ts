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
import { DAG_PB, type Retrieval } from './network.ts'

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
  try {
    const node = decodePb(bytes)
    if (node.Data == null) throw new Error('no data')
    unixfs = UnixFS.unmarshal(node.Data)
    links = node.Links
  } catch {
    throw unsupported('a dag-pb node that is not UnixFS')
  }
  if (unixfs.type === 'directory')
    return { kind: 'directory', cid, links, fanout: undefined }
  if (unixfs.type === 'hamt-sharded-directory')
    return {
      kind: 'directory',
      cid,
      links,
      fanout: Number(unixfs.fanout ?? 256n),
    }
  if (unixfs.type === 'file' || unixfs.type === 'raw') {
    const data = unixfs.data ?? new Uint8Array(0)
    if (links.length !== unixfs.blockSizes.length)
      throw unsupported('a file whose links and block sizes differ')
    return {
      kind: 'file',
      cid,
      size: Number(unixfs.fileSize()),
      data,
      links: links.map((link, index) => ({
        cid: link.Hash,
        size: Number(unixfs.blockSizes[index]),
      })),
    }
  }
  throw unsupported(`a UnixFS ${unixfs.type}`)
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

/**
 * Every entry of a directory, sorted by name. A HAMT directory costs one
 * block per shard, which a CAR-capable provider sends in one response.
 *
 * @param retrieval - The request's blocks.
 * @param directory - The directory.
 */
export async function entries(
  retrieval: Retrieval,
  directory: DirectoryNode
): Promise<DirectoryLink[]> {
  const out: DirectoryLink[] = []
  const visit = async (shard: DirectoryNode): Promise<void> => {
    const skip = shard.fanout == null ? 0 : prefixLength(shard.fanout)
    for (const link of shard.links) {
      const name = link.Name ?? ''
      if (shard.fanout != null && name.length === skip) {
        retrieval.plan = { cid: directory.cid, path: [], scope: 'entity' }
        const node = decodeNode(link.Hash, await retrieval.get(link.Hash))
        if (node.kind !== 'directory' || node.fanout == null)
          throw unsupported('a HAMT directory with a malformed shard')
        await visit(node)
      } else {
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
      retrieval.hint(wanted.slice(index + 1).map((next) => next.cid))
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
