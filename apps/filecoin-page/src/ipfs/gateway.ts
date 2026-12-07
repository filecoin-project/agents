/**
 * The gateway's operations: describe a path, open a file, and list a tree.
 * They are what the service worker calls. Nothing here touches a service
 * worker API, so the tests run them in Node.js against a fake provider.
 *
 * @module
 */

import { type Cid, DAG_PB_CODEC, RAW_CODEC } from '@filecoin-project/unixfs/cid'
import { looksEncrypted, typeFromBytes, typeFromName } from '../shared/media.ts'
import { type ByteRange, resolveRange } from '../shared/range.ts'
import { RetrievalError } from './errors.ts'
import { type Network, type Plan, Retrieval } from './network.ts'
import {
  type DirectoryNode,
  decodeNode,
  entries,
  type FileNode,
  type ListBudget,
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
/** The most path text one listing returns, in UTF-16 code units: the paths of 5,000 entries at about 800 each. */
const MAX_TREE_PATH_LENGTH = 4 * 1024 * 1024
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
  /** Whether a range picked the bytes. */
  partial: boolean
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
    apart?: Cid
  ): Promise<Stat> {
    if (node.kind === 'directory') {
      // In a HAMT the lookup may fetch a shard. The plan that brought the directory cannot hold
      // it, so the plan names the file, as a guess that one provider's 404 ends.
      retrieval.plan = {
        cid: node.cid,
        path: ['index.html'],
        scope: 'block',
        guess: true,
      }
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
   * Whether the root is a directory with an entry of this name. The root is
   * read first, and it is usually in the cache. An unsharded directory then
   * answers without a request, and a HAMT one fetches only the shards on the
   * name's path. The name is a guess, so one provider's 404 ends the plan.
   *
   * @param root - The root CID.
   * @param name - The entry's name.
   * @param signal - Stops the lookup.
   * @param dir - The directory under the root that holds the entry, such as the path of a DNSLink record. The root itself by default.
   * @throws {RetrievalError} `no-providers`, `unavailable`, `bad-block`, or `unsupported`. `not-found` when `dir` names nothing.
   */
  async has(
    root: Cid,
    name: string,
    signal?: AbortSignal,
    dir: readonly string[] = []
  ): Promise<boolean> {
    const retrieval = new Retrieval(this.network, root, signal)
    try {
      const node = await resolve(retrieval, root, dir, { scope: 'block' })
      if (node.kind !== 'directory') return false
      retrieval.plan = {
        cid: node.cid,
        path: [name],
        scope: 'block',
        guess: true,
      }
      return (await lookup(retrieval, node, name)) != null
    } finally {
      retrieval.close()
    }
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
    root: Cid,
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
    root: Cid,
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
      // A suffix range asks for the last bytes, which `entity-bytes` writes as a negative start.
      const bytes =
        range == null
          ? undefined
          : 'first' in range
            ? ([range.first, range.last] as const)
            : range.suffix > 0
              ? ([-range.suffix, undefined] as const)
              : undefined
      // `bytes=-0` asks for no byte and ends in a 416, so only the file's own block is needed
      // to learn its size. An entity CAR without a range would bring every block of the file.
      const scope: Plan['scope'] =
        range != null && 'suffix' in range && range.suffix === 0
          ? 'block'
          : 'entity'
      let name = segments.at(-1) ?? ''
      let node = await resolve(retrieval, root, segments, { scope, bytes })
      if (node.kind === 'directory') {
        if (options.index !== true) {
          const stat = await this.#describe(retrieval, node, name)
          retrieval.close()
          return stat
        }
        const plan: Plan = {
          cid: node.cid,
          path: ['index.html'],
          scope,
          bytes,
        }
        // Until the directory is read, the file is a guess, and one provider's 404 ends the plan.
        retrieval.plan = { ...plan, guess: true }
        const index = await lookup(retrieval, node, 'index.html')
        if (index == null) {
          retrieval.close()
          return {
            cid: node.cid.toString(),
            kind: 'directory',
            size: 0,
            index: false,
          }
        }
        // The verified directory lists the file, so the path is no longer a guess.
        retrieval.plan = plan
        name = 'index.html'
        node = decodeNode(index, await retrieval.get(index))
        if (node.kind !== 'file')
          throw new RetrievalError(
            'unsupported',
            'This directory has an index.html that is not a file'
          )
      }
      const file = node
      // The range is checked first: a request that ends in a 416 reads no byte to find the type.
      const selected = resolveRange(range, file.size)
      if (selected == null) {
        const error = new RetrievalError(
          'bad-range',
          'No byte of the file is in the range'
        )
        error.size = file.size
        throw error
      }
      const stat = await this.#describe(
        retrieval,
        file,
        name,
        bytes != null && bytes[0] !== 0 ? root : undefined
      )
      const { start, end, partial } = selected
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
      return { stat, start, end, partial, body }
    } catch (error) {
      retrieval.close()
      // A provider may refuse a range past the file's end with a 400, and then no bytes say how
      // large the file is. The metadata alone answers that, and the range gets its 416.
      // It is asked only when a provider did refuse the range, so providers that are down are not asked twice.
      const { range } = options
      if (
        range != null &&
        retrieval.rangeRefused &&
        error instanceof RetrievalError &&
        error.code === 'unavailable'
      ) {
        const { signal } = options
        let stat = await this.stat(root, segments, signal).catch(
          () => undefined
        )
        // A directory is served through its index.html, so that file's size decides.
        if (
          stat?.kind === 'directory' &&
          stat.index === true &&
          options.index === true
        )
          stat = await this.stat(
            root,
            [...segments, 'index.html'],
            signal
          ).catch(() => undefined)
        if (stat?.kind === 'file' && resolveRange(range, stat.size) == null) {
          const refused = new RetrievalError(
            'bad-range',
            'No byte of the file is in the range'
          )
          refused.size = stat.size
          throw refused
        }
      }
      throw error
    }
  }

  /**
   * List a directory and every directory under it, breadth-first, one batch
   * per directory. A raw child is a file by its codec. A dag-pb child costs
   * one block to tell a file from a directory, and those blocks are fetched
   * {@link LIST_CONCURRENCY} at a time. The listing stops after
   * {@link MAX_TREE_ENTRIES} entries, or as many HAMT shards.
   *
   * @returns Whether the listing stopped before it had every entry.
   * @param root - The root CID.
   * @param segments - The decoded path segments of the directory.
   * @param signal - Stops the listing.
   * @throws {RetrievalError} `not-found` when the path is not a directory, or a retrieval error.
   */
  async *tree(
    root: Cid,
    segments: readonly string[],
    signal?: AbortSignal
  ): AsyncGenerator<TreeEntry[], boolean, undefined> {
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
      // One budget for the whole listing: a tree of many small HAMT directories is capped like one large one.
      const budget: ListBudget = {
        entries: MAX_TREE_ENTRIES,
        shards: MAX_TREE_ENTRIES,
        truncated: false,
      }
      /** Path text the listing may still return. */
      let room = MAX_TREE_PATH_LENGTH
      for (let next = queue.shift(); next != null; next = queue.shift()) {
        const { node, prefix } = next
        // Only the entries the listing has room for are read and typed.
        const listed = await entries(retrieval, node, budget)
        // Every entry carries its whole path, so a deep chain of long names is cut by its text too.
        const links = listed.filter((link) => {
          room -= prefix.length + link.name.length
          return room >= 0
        })
        if (links.length < listed.length) budget.truncated = true
        const batch = await pool(
          links,
          LIST_CONCURRENCY,
          async (link): Promise<TreeEntry> => {
            const path = prefix + link.name
            if (link.cid.code === RAW_CODEC)
              return { path, kind: 'file', size: link.tsize }
            if (link.cid.code !== DAG_PB_CODEC)
              return { path, kind: 'file', size: 0 }
            const bytes = await typing.get(link.cid)
            let child: FileNode | DirectoryNode
            try {
              child = decodeNode(link.cid, bytes)
            } catch (error) {
              // An entry this gateway cannot read, such as a symlink, is listed as an empty file,
              // so the entries beside it stay browsable. Opening it gives the reason.
              if (
                error instanceof RetrievalError &&
                error.code === 'unsupported'
              )
                return { path, kind: 'file', size: 0 }
              throw error
            }
            if (child.kind === 'file')
              return { path, kind: 'file', size: child.size }
            queue.push({ node: child, prefix: `${path}/` })
            return { path, kind: 'directory', size: 0 }
          }
        )
        yield batch
        if (budget.truncated) return true
        if (budget.entries <= 0) return queue.length > 0
      }
      return false
    } finally {
      retrieval.close()
      typing.close()
    }
  }
}
