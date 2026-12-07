/**
 * UnixFS over a {@link Retrieval}: resolve a path, list a directory, and
 * read a byte range of a file. Delegates UnixFS decoding and traversal to
 * `@filecoin-project/unixfs`, setting the retrieval's CAR plan and read-ahead
 * hints before each fetch and translating `UnixFSError` into `RetrievalError`.
 *
 * @see https://specs.ipfs.tech/unixfs/
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs/cid'
import { UnixFSError } from '@filecoin-project/unixfs/errors'
import {
  decodeUnixfsNode,
  type ListDirectoryBudget,
  listDirectory,
  lookupDirectory,
  readUnixfsFile,
  resolveUnixfs,
  type UnixFSDirectoryEntry,
  type UnixFSDirectoryNode,
  type UnixFSFileNode,
  type UnixFSNode,
} from '@filecoin-project/unixfs/exporter'
import { RetrievalError } from './errors.ts'
import { READ_AHEAD, type Retrieval } from './network.ts'

/** A file: a raw leaf or a dag-pb UnixFS file node. */
export type FileNode = UnixFSFileNode

/** A directory, plain or HAMT-sharded. */
export type DirectoryNode = UnixFSDirectoryNode

/** Any node a gateway path can end at. */
export type Node = FileNode | DirectoryNode

/** One entry of a directory. */
export type DirectoryLink = UnixFSDirectoryEntry

/** What a listing may still read. One budget covers every directory of a listing. */
export type ListBudget = ListDirectoryBudget

/** What the last block of a path resolution should arrive with. */
export interface ResolveOptions {
  /** `block` for metadata only. `entity` when the file's bytes are read next. */
  scope: 'block' | 'entity'
  /** With `entity`, the byte range read next. */
  bytes?: readonly [number, number | undefined] | undefined
}

/** Map `@filecoin-project/unixfs` errors into gateway {@link RetrievalError}s. */
function asRetrievalError(error: unknown): never {
  if (error instanceof UnixFSError) {
    throw new RetrievalError(
      error.code === 'not-found' ? 'not-found' : 'unsupported',
      error.message
    )
  }
  throw error
}

/** Reject UnixFS symlinks as unsupported by the gateway. */
function rejectSymlink(node: UnixFSNode): Node {
  if (node.kind === 'symlink') {
    throw new RetrievalError(
      'unsupported',
      'This gateway cannot read a UnixFS symlink'
    )
  }
  return node
}

/**
 * Decode a block as a UnixFS node. Accepts `raw` (`0x55`) and `dag-pb`
 * (`0x70`) blocks only.
 *
 * @param cid - The block's CID.
 * @param bytes - The verified block.
 * @throws {RetrievalError} `unsupported` for non-UnixFS codecs, symlinks, or invalid dag-pb nodes.
 */
export function decodeNode(cid: Cid, bytes: Uint8Array): Node {
  try {
    return rejectSymlink(decodeUnixfsNode(cid, bytes))
  } catch (error) {
    asRetrievalError(error)
  }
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
): Promise<Cid | undefined> {
  try {
    return await lookupDirectory(retrieval, directory, name)
  } catch (error) {
    asRetrievalError(error)
  }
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
  budget?: ListBudget
): Promise<DirectoryLink[]> {
  try {
    return await listDirectory(retrieval, directory, {
      budget,
      beforeShard: (_shardCid, rootDir) => {
        retrieval.plan = { cid: rootDir.cid, path: [], scope: 'entity' }
      },
    })
  } catch (error) {
    asRetrievalError(error)
  }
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
  root: Cid,
  segments: readonly string[],
  options: ResolveOptions
): Promise<Node> {
  try {
    return rejectSymlink(
      await resolveUnixfs(retrieval, root, segments, {
        beforeBlock: (cid, path) => {
          retrieval.plan = {
            cid,
            path,
            scope: options.scope,
            bytes: options.bytes,
          }
        },
      })
    )
  } catch (error) {
    asRetrievalError(error)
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
  try {
    yield* readUnixfsFile(retrieval, file, {
      start,
      end,
      readAhead: READ_AHEAD,
      beforeChild: (child, upcoming) => {
        retrieval.hint(upcoming)
        retrieval.plan = {
          cid: file.cid,
          path: [],
          scope: 'entity',
          bytes: [Math.max(start, child.offset), end - 1],
        }
      },
    })
  } catch (error) {
    asRetrievalError(error)
  }
}
