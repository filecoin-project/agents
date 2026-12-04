/**
 * The gateway's operations: describe a path, open a file, and list a tree.
 * They are what the service worker calls. Nothing here touches a service
 * worker API, so the tests run them in Node.js against a fake provider.
 *
 * @module
 */

import type { CID } from 'multiformats/cid'
import { looksEncrypted, typeFromBytes, typeFromName } from '../shared/media.ts'
import { type ByteRange, resolveRange } from '../shared/range.ts'
import { RetrievalError } from './errors.ts'
import { DAG_PB, type Network, Retrieval } from './network.ts'
import {
  type DirectoryNode,
  decodeNode,
  entries,
  type FileNode,
  lookup,
  readFile,
  resolve,
} from './unixfs.ts'

/** Files up to this size keep their leaves in the persistent store. */
const PERSIST_FILE_BYTES = 8 * 1024 * 1024
/** Bytes of a file read to guess its type when its name says nothing. */
const SNIFF_BYTES = 512
/** Entries one tree listing returns at most. */
export const MAX_TREE_ENTRIES = 5000
/** Block requests in flight while a listing learns which children are directories. */
const LIST_CONCURRENCY = 12

/** What a path names. */
export interface Stat {
  /** The CID of the file or directory. */
  cid: string
  kind: 'file' | 'directory'
  /** A file's size in bytes. 0 for a directory. */
  size: number
  /** A file's content type, without parameters. */
  type?: string
  /** For a directory: whether it has an `index.html`, so it renders as a web page. */
  index?: boolean
  /** For a file: whether its first bytes look like a Filecoin Encryption Envelope. */
  encrypted?: boolean
}

/** One entry of a tree listing. */
export interface TreeEntry {
  /** The path under the listed directory, such as `src/app.ts`. */
  path: string
  kind: 'file' | 'directory'
  /** A file's size in bytes. 0 for a directory. */
  size: number
}

/** An opened file. */
export interface OpenFile {
  stat: Stat
  /** The first byte of `body`. */
  start: number
  /** One past the last byte of `body`. */
  end: number
  /** The verified bytes. Cancelling it stops the download. */
  body: ReadableStream<Uint8Array>
}

/** Collect the first `length` bytes of a file. */
async function head(
  retrieval: Retrieval,
  file: FileNode,
  length: number
): Promise<Uint8Array> {
  const out = new Uint8Array(Math.min(length, file.size))
  let filled = 0
  for await (const chunk of readFile(retrieval, file, 0, out.length)) {
    out.set(chunk, filled)
    filled += chunk.length
  }
  return out
}

/** Run `task` over `items`, at most `limit` at a time, keeping their order. */
async function pool<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++
        out[index] = await task(items[index] as T)
      }
    })
  )
  return out
}

/** A verifying gateway over a {@link Network}. */
export class Gateway {
  /** The shared providers and caches. */
  readonly network: Network

  /** @param network - The shared providers and caches. */
  constructor(network: Network) {
    this.network = network
  }

  /**
   * Describe a resolved node. Reads a file's first bytes only when its name
   * gives no type. Those bytes go to the store whatever the file's size, so a
   * later range request does not ask for them again.
   *
   * @param apart - The root CID, when `retrieval` holds a CAR open for a
   *   range that starts past the first bytes. The first bytes then come
   *   from a request of their own, and the open CAR is not read through to
   *   look for them.
   */
  async #describe(
    retrieval: Retrieval,
    node: FileNode | DirectoryNode,
    name: string,
    apart?: CID
  ): Promise<Stat> {
    if (node.kind === 'directory') {
      const index = await lookup(retrieval, node, 'index.html')
      return {
        cid: node.cid.toString(),
        kind: 'directory',
        size: 0,
        index: index != null,
      }
    }
    const stat: Stat = {
      cid: node.cid.toString(),
      kind: 'file',
      size: node.size,
    }
    const named = typeFromName(name)
    if (named != null) return { ...stat, type: named }
    let first: Uint8Array
    if (apart == null) {
      retrieval.persistLeaves = true
      first = await head(retrieval, node, SNIFF_BYTES)
    } else {
      const sniff = new Retrieval(this.network, apart, retrieval.signal)
      try {
        first = await head(sniff, node, SNIFF_BYTES)
      } finally {
        sniff.close()
      }
    }
    if (looksEncrypted(first))
      return { ...stat, type: 'application/octet-stream', encrypted: true }
    return { ...stat, type: typeFromBytes(first) }
  }

  /**
   * Describe what a path names, without reading a file's contents.
   *
   * @param root - The root CID.
   * @param segments - The decoded path segments.
   * @param signal - Stops the lookup.
   * @throws {RetrievalError} `not-found`, `no-providers`, `unavailable`, `bad-block`, or `unsupported`.
   */
  async stat(
    root: CID,
    segments: readonly string[],
    signal?: AbortSignal
  ): Promise<Stat> {
    const retrieval = new Retrieval(this.network, root, signal)
    try {
      const node = await resolve(retrieval, root, segments, { scope: 'block' })
      return await this.#describe(retrieval, node, segments.at(-1) ?? '')
    } finally {
      retrieval.close()
    }
  }

  /**
   * Open the file at a path. A path that names a directory opens its
   * `index.html` when `index` is set.
   *
   * On a cold cache one CAR request resolves the path and streams the bytes.
   * A directory's `index.html` costs a second one.
   *
   * @param root - The root CID.
   * @param segments - The decoded path segments.
   * @param options - The byte range, whether a directory opens its index, and the request's signal.
   * @returns The file, or the directory's stat when it has no index to open.
   * @throws {RetrievalError} `not-found`, `bad-range`, `no-providers`, `unavailable`, `bad-block`, or `unsupported`.
   */
  async open(
    root: CID,
    segments: readonly string[],
    options: {
      range?: ByteRange | undefined
      index?: boolean
      signal?: AbortSignal
    } = {}
  ): Promise<OpenFile | Stat> {
    const retrieval = new Retrieval(this.network, root, options.signal)
    try {
      const { range } = options
      const bytes =
        range != null && 'first' in range
          ? ([range.first, range.last] as const)
          : undefined
      let name = segments.at(-1) ?? ''
      let node = await resolve(retrieval, root, segments, {
        scope: 'entity',
        bytes,
      })
      if (node.kind === 'directory') {
        if (options.index !== true) {
          const stat = await this.#describe(retrieval, node, name)
          retrieval.close()
          return stat
        }
        retrieval.plan = {
          cid: node.cid,
          path: ['index.html'],
          scope: 'entity',
          bytes,
        }
        const index = await lookup(retrieval, node, 'index.html')
        if (index == null) {
          const stat = await this.#describe(retrieval, node, name)
          retrieval.close()
          return stat
        }
        name = 'index.html'
        node = decodeNode(index, await retrieval.get(index))
        if (node.kind !== 'file')
          throw new RetrievalError(
            'unsupported',
            'This directory has an index.html that is not a file'
          )
      }
      const file = node
      const stat = await this.#describe(
        retrieval,
        file,
        name,
        bytes != null && bytes[0] > 0 ? root : undefined
      )
      const selected = resolveRange(range, file.size)
      if (selected == null)
        throw new RetrievalError(
          'bad-range',
          'The range starts past the end of the file'
        )
      const { start, end } = selected
      retrieval.persistLeaves = file.size <= PERSIST_FILE_BYTES
      const chunks = readFile(retrieval, file, start, end)
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const { done, value } = await chunks.next()
              if (done === true) {
                controller.close()
                retrieval.close()
              } else controller.enqueue(value)
            } catch (error) {
              retrieval.close()
              controller.error(error)
            }
          },
          async cancel() {
            retrieval.close()
            await chunks.return().catch(() => undefined)
          },
        },
        { highWaterMark: 0 }
      )
      return { stat, start, end, body }
    } catch (error) {
      retrieval.close()
      throw error
    }
  }

  /**
   * List a directory and every directory under it, breadth-first, one batch
   * per directory. A raw child is a file by its codec. A dag-pb child costs
   * one block to tell a file from a directory, and those blocks are fetched
   * {@link LIST_CONCURRENCY} at a time. The listing stops after
   * {@link MAX_TREE_ENTRIES} entries.
   *
   * @param root - The root CID.
   * @param segments - The decoded path segments of the directory.
   * @param signal - Stops the listing.
   * @throws {RetrievalError} `not-found` when the path is not a directory, or a retrieval error.
   */
  async *tree(
    root: CID,
    segments: readonly string[],
    signal?: AbortSignal
  ): AsyncGenerator<TreeEntry[], void, undefined> {
    const retrieval = new Retrieval(this.network, root, signal)
    // Children are typed on their own retrieval: it has no CAR open, so its requests can run side by side.
    const typing = new Retrieval(this.network, root, signal)
    try {
      const start = await resolve(retrieval, root, segments, {
        scope: 'entity',
      })
      if (start.kind !== 'directory')
        throw new RetrievalError(
          'not-found',
          'The path does not name a directory'
        )
      const queue: { node: DirectoryNode; prefix: string }[] = [
        { node: start, prefix: '' },
      ]
      let count = 0
      for (let next = queue.shift(); next != null; next = queue.shift()) {
        const { node, prefix } = next
        const links = await entries(retrieval, node)
        const batch = await pool(
          links,
          LIST_CONCURRENCY,
          async (link): Promise<TreeEntry> => {
            const path = prefix + link.name
            if (link.cid.code !== DAG_PB)
              return { path, kind: 'file', size: link.tsize }
            const child = decodeNode(link.cid, await typing.get(link.cid))
            if (child.kind === 'file')
              return { path, kind: 'file', size: child.size }
            queue.push({ node: child, prefix: `${path}/` })
            return { path, kind: 'directory', size: 0 }
          }
        )
        const room = MAX_TREE_ENTRIES - count
        yield batch.slice(0, room)
        count += batch.length
        if (count >= MAX_TREE_ENTRIES) return
      }
    } finally {
      retrieval.close()
      typing.close()
    }
  }
}
