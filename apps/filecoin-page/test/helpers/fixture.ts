/**
 * Test fixtures: UnixFS DAGs built with the reference importer, and a
 * trustless gateway and delegated router that serve them. The gateway runs
 * in process as a `fetch` function for the unit tests, and over HTTP for the
 * browser tests.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/
 * @module
 */

import type { Cid } from '@filecoin-project/unixfs'
import { CarWriter } from '@ipld/car'
import { importer } from 'ipfs-unixfs-importer'
import { fixedSize } from 'ipfs-unixfs-importer/chunker'
import { CID } from 'multiformats/cid'
import type { Retrieval } from '../../src/ipfs/network.ts'
import {
  type DirectoryNode,
  decodeNode,
  lookup,
  type Node,
} from '../../src/ipfs/unixfs.ts'

/** A DAG in memory. */
export interface Dag {
  root: CID
  blocks: Map<string, Uint8Array>
}

/** How {@link buildDag} imports. */
export interface DagOptions {
  /** Bytes per leaf. Defaults to 1024, so small files have several levels. */
  chunk?: number
  /** Links per file node. Defaults to 4. */
  width?: number
  /** Bytes of directory above which it becomes a HAMT. Defaults to the importer's 256 KiB. */
  shardAt?: number
  /** Write dag-pb leaves and CIDv0, as old `ipfs add` did. */
  legacy?: boolean
}

/**
 * Import files into a DAG under one wrapping directory.
 *
 * @param files - Path to bytes.
 * @param options - The importer's layout.
 */
export async function buildDag(
  files: Record<string, Uint8Array | string>,
  options: DagOptions = {}
): Promise<Dag> {
  const blocks = new Map<string, Uint8Array>()
  const blockstore = {
    async put(cid: CID, bytes: Uint8Array) {
      blocks.set(cid.toString(), bytes)
      return cid
    },
    async *get(cid: CID) {
      yield blocks.get(cid.toString()) as Uint8Array
    },
    async has(cid: CID) {
      return blocks.has(cid.toString())
    },
  }
  let root: CID | undefined
  const source = Object.entries(files).map(([path, content]) => ({
    path,
    content:
      typeof content === 'string' ? new TextEncoder().encode(content) : content,
  }))
  for await (const entry of importer(
    source,
    blockstore as never,
    {
      cidVersion: options.legacy === true ? 0 : 1,
      rawLeaves: options.legacy !== true,
      wrapWithDirectory: true,
      chunker: fixedSize({ chunkSize: options.chunk ?? 1024 }),
      layout: undefined,
      maxChildrenPerNode: options.width ?? 4,
      ...(options.shardAt != null && {
        shardSplitThresholdBytes: options.shardAt,
      }),
    } as never
  )) {
    root = entry.cid
  }
  if (root == null) throw new Error('The importer wrote no root')
  return { root, blocks }
}

/**
 * The CID of one entry of a DAG's root directory, so a test can use a file
 * as a root of its own.
 *
 * @param dag - The DAG.
 * @param name - The entry's name.
 */
export async function childOf(dag: Dag, name: string): Promise<CID> {
  const node = decodeNode(
    dag.root,
    dag.blocks.get(dag.root.toString()) as Uint8Array
  )
  const child = await lookup(reader(dag.blocks), node as DirectoryNode, name)
  if (child == null) throw new Error(`The DAG has no ${name}`)
  return CID.decode(child.bytes)
}

/** Deterministic bytes: byte `i` is a function of `i` and `seed`. */
export function pattern(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length)
  let x = seed * 2654435761
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = x >>> 24
  }
  return out
}

/** One request the fake gateway served. */
export interface Served {
  origin: string
  kind: 'routing' | 'car' | 'raw'
  url: string
  status: number
}

/** How one fake provider behaves. */
export interface ProviderBehavior {
  /** Answer CAR requests with 501, like a gateway that serves only blocks. */
  noCar?: boolean
  /** Fail CAR requests with a network error, like a gateway that answers them without CORS headers. */
  carBlocked?: boolean
  /** Flip a bit in every block, like a provider that serves damaged data. */
  corrupt?: boolean
  /** Fail every request with a network error. */
  down?: boolean
  /** End every CAR stream after this many blocks. */
  cutAfter?: number
  /** Milliseconds to wait before answering. */
  delay?: number
  /** Answer a CAR request with headers and then send nothing. */
  stall?: boolean
  /** Answer a block request with this many bytes of zeros. */
  flood?: number
}

/** A fake delegated router and trustless gateways over one or more DAGs. */
export interface FakeWeb {
  /** The `fetch` to inject. */
  fetch: typeof fetch
  /** Every request served, in order. */
  log: Served[]
  /** The router's base URL. */
  router: string
}

const reader = (blocks: Map<string, Uint8Array>): Retrieval =>
  ({
    plan: undefined,
    hint() {},
    async get(cid: Cid) {
      const bytes =
        blocks.get(cid.toString()) ??
        blocks.get(CID.decode(cid.bytes).toV1().toString())
      if (bytes == null) throw new Error(`missing ${cid}`)
      return bytes
    },
  }) as unknown as Retrieval

/** The blocks a trustless gateway sends for a CAR request, depth-first with duplicates. */
async function* carBlocks(
  blocks: Map<string, Uint8Array>,
  cid: CID,
  path: string[],
  scope: string,
  range: [number, number] | undefined
): AsyncGenerator<{ cid: CID; bytes: Uint8Array }> {
  const get = reader(blocks)
  const block = async (id: Cid) => ({
    cid: CID.decode(id.bytes),
    bytes: await get.get(id),
  })
  let node: Node = decodeNode(cid, await get.get(cid))
  yield await block(cid)
  for (const name of path) {
    if (node.kind !== 'directory') return
    // A HAMT lookup reads the shards on the way, which the CAR carries too.
    const seen: Cid[] = []
    const tracing = {
      ...get,
      get: async (id: Cid) => {
        seen.push(id)
        return await get.get(id)
      },
    } as unknown as Retrieval
    const next = await lookup(tracing, node, name)
    for (const shard of seen) yield await block(shard)
    if (next == null) return
    node = decodeNode(next, await get.get(next))
    yield await block(next)
  }
  if (scope === 'block') return
  async function* shards(
    dir: DirectoryNode
  ): AsyncGenerator<{ cid: CID; bytes: Uint8Array }> {
    if (dir.fanout == null) return
    const pad = (dir.fanout - 1).toString(16).length
    for (const link of dir.links) {
      if ((link.name ?? '').length !== pad) continue
      yield await block(link.hash)
      yield* shards(
        decodeNode(link.hash, await get.get(link.hash)) as DirectoryNode
      )
    }
  }
  async function* file(
    parent: Extract<Node, { kind: 'file' }>,
    base: number
  ): AsyncGenerator<{ cid: CID; bytes: Uint8Array }> {
    let position = base + parent.data.length
    for (const link of parent.links) {
      const at = position
      position += link.size
      if (range != null && (at + link.size <= range[0] || at > range[1]))
        continue
      yield await block(link.cid)
      const child = decodeNode(link.cid, await get.get(link.cid))
      if (child.kind === 'file') yield* file(child, at)
    }
  }
  if (node.kind === 'directory') yield* shards(node)
  else yield* file(node, 0)
}

/**
 * A fake web: one delegated router at `https://router.test` and one
 * trustless gateway per entry of `providers`.
 *
 * @param dags - The DAGs every provider serves.
 * @param providers - Gateway origin to behavior. Defaults to one good provider at `https://sp1.test`.
 */
export function fakeWeb(
  dags: Dag[],
  providers: Record<string, ProviderBehavior> = { 'https://sp1.test': {} }
): FakeWeb {
  const blocks = new Map<string, Uint8Array>()
  for (const dag of dags)
    for (const [key, bytes] of dag.blocks) blocks.set(key, bytes)
  const log: Served[] = []
  const router = 'https://router.test'
  const damage = (bytes: Uint8Array): Uint8Array => {
    const copy = bytes.slice()
    if (copy.length > 0)
      copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 1
    return copy
  }
  const handle = async (
    url: URL,
    signal: AbortSignal | undefined
  ): Promise<Response> => {
    if (url.origin === router) {
      const lines = Object.keys(providers).map((origin) => {
        const { hostname, port, protocol } = new URL(origin)
        const scheme = protocol === 'https:' ? 'https' : 'http'
        const host = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? 'ip4' : 'dns'
        const addr = `/${host}/${hostname}/tcp/${port || (scheme === 'https' ? 443 : 80)}/${scheme}`
        return JSON.stringify({
          Schema: 'peer',
          ID: `12D3Koo${hostname}`,
          Addrs: [addr],
          Protocols: ['transport-ipfs-gateway-http'],
        })
      })
      log.push({ origin: router, kind: 'routing', url: url.href, status: 200 })
      return new Response(`${lines.join('\n')}\n`, {
        headers: { 'content-type': 'application/x-ndjson' },
      })
    }
    const behavior = providers[url.origin]
    if (behavior == null)
      throw new TypeError(`fetch failed: ${url.origin} does not exist`)
    const format = url.searchParams.get('format')
    const kind = format === 'car' ? 'car' : 'raw'
    const served = (status: number): void => {
      log.push({ origin: url.origin, kind, url: url.href, status })
    }
    if (behavior.delay != null)
      await new Promise((resolve) => setTimeout(resolve, behavior.delay))
    signal?.throwIfAborted()
    if (behavior.down === true) {
      served(0)
      throw new TypeError('fetch failed')
    }
    const [, , cidText, ...rest] = url.pathname.split('/')
    const cid = CID.parse(cidText ?? '')
    const path = rest.filter((part) => part !== '').map(decodeURIComponent)
    if (!blocks.has(cid.toString()) && !blocks.has(cid.toV1().toString())) {
      served(404)
      return new Response('not found', { status: 404 })
    }
    if (kind === 'raw' && behavior.flood != null) {
      served(200)
      return new Response(new Uint8Array(behavior.flood), {
        headers: { 'content-type': 'application/vnd.ipld.raw' },
      })
    }
    if (kind === 'car' && behavior.stall === true) {
      served(200)
      return new Response(new ReadableStream<Uint8Array>({}), {
        headers: { 'content-type': 'application/vnd.ipld.car; version=1' },
      })
    }
    if (kind === 'raw') {
      const bytes = (blocks.get(cid.toString()) ??
        blocks.get(cid.toV1().toString())) as Uint8Array
      served(200)
      return new Response(
        (behavior.corrupt === true ? damage(bytes) : bytes) as BodyInit,
        {
          headers: { 'content-type': 'application/vnd.ipld.raw' },
        }
      )
    }
    if (behavior.carBlocked === true) {
      served(0)
      throw new TypeError('Failed to fetch')
    }
    if (behavior.noCar === true) {
      served(501)
      return new Response('no car', { status: 501 })
    }
    const bytesParam = url.searchParams.get('entity-bytes')
    let range: [number, number] | undefined
    if (bytesParam != null) {
      const [from, to] = bytesParam.split(':')
      range = [Number(from), to === '*' ? Number.MAX_SAFE_INTEGER : Number(to)]
    }
    // A path that does not resolve is a 404, as frisbii answers it.
    const sequence: { cid: CID; bytes: Uint8Array }[] = []
    for await (const block of carBlocks(
      blocks,
      cid,
      path,
      url.searchParams.get('dag-scope') ?? 'all',
      range
    ))
      sequence.push(block)
    const resolved = await (async () => {
      let node = decodeNode(
        cid,
        blocks.get(cid.toString()) ??
          (blocks.get(cid.toV1().toString()) as Uint8Array)
      )
      for (const name of path) {
        if (node.kind !== 'directory') return false
        const next = await lookup(reader(blocks), node, name)
        if (next == null) return false
        node = decodeNode(next, await reader(blocks).get(next))
      }
      return true
    })()
    if (!resolved) {
      served(404)
      return new Response('path not found', { status: 404 })
    }
    const { writer, out } = CarWriter.create([cid])
    void (async () => {
      let sent = 0
      for (const block of sequence) {
        if (behavior.cutAfter != null && sent++ >= behavior.cutAfter) break
        await writer.put({
          cid: block.cid,
          bytes: behavior.corrupt === true ? damage(block.bytes) : block.bytes,
        })
      }
      await writer.close()
    })()
    served(200)
    const iterator = out[Symbol.asyncIterator]()
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await iterator.next()
          if (done === true) controller.close()
          else controller.enqueue(value)
        },
      }),
      {
        headers: {
          'content-type':
            'application/vnd.ipld.car; version=1; order=dfs; dups=y',
        },
      }
    )
  }
  return {
    log,
    router,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
      await handle(
        new URL(
          typeof input === 'string' || input instanceof URL ? input : input.url
        ),
        init?.signal ?? undefined
      )) as typeof fetch,
  }
}

/** Read a stream to the end. */
export async function collect(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
