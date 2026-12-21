/**
 * Test fixtures: UnixFS DAGs built with `@filecoin-project/unixfs`, and a
 * trustless gateway and delegated router that serve them. Vitest and the
 * end-to-end HTTP server share the same MSW handlers.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/
 * @module
 */

import { writeCar } from '@filecoin-project/car'
import { encodeCarHeader } from '@filecoin-project/car/header'
import {
  encryptPlan,
  type OwnerSigner,
  planInnerCar,
} from '@filecoin-project/encryption'
import {
  type Cid,
  DAG_PB_CODEC,
  decodeDagPb,
  encodeDagPb,
  encodeUnixfs,
  hashBlock,
  importUnixfs,
  parseCid,
  RAW_CODEC,
  toCidV0,
  toCidV1,
} from '@filecoin-project/unixfs'
import { http, type RequestHandler } from 'msw'
import type { Retrieval } from '../../src/ipfs/network.ts'
import {
  type DirectoryNode,
  decodeNode,
  lookup,
  type Node,
} from '../../src/ipfs/unixfs.ts'

/** A DAG in memory. */
export interface Dag {
  root: Cid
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
 * Convert a CIDv1 raw-leaves UnixFS DAG into a legacy CIDv0 DAG with `dag-pb`
 * leaves, matching old `ipfs add` output.
 *
 * @param dag - The CIDv1 DAG to convert.
 */
async function toLegacyDag(dag: Dag): Promise<Dag> {
  const blocks = new Map<string, Uint8Array>()
  const cache = new Map<string, { cid: Cid; tsize: bigint }>()

  const convert = async (cid: Cid): Promise<{ cid: Cid; tsize: bigint }> => {
    const key = cid.toString()
    const cached = cache.get(key)
    if (cached != null) return cached
    const bytes = dag.blocks.get(key)
    if (bytes == null) throw new Error(`Missing block ${key}`)

    let pbBytes: Uint8Array
    let childrenSize = 0n
    if (cid.code === RAW_CODEC) {
      pbBytes = encodeDagPb(
        {
          data: encodeUnixfs({
            type: 'file',
            data: bytes.length > 0 ? bytes : undefined,
            fileSize: BigInt(bytes.length),
            blockSizes: [],
          }),
          links: [],
        },
        { sortLinks: false }
      )
    } else {
      const node = decodeDagPb(bytes)
      const links = []
      for (const link of node.links) {
        const child = await convert(link.hash)
        childrenSize += child.tsize
        links.push({
          hash: child.cid,
          ...(link.name !== undefined && { name: link.name }),
          tsize: child.tsize,
        })
      }
      pbBytes = encodeDagPb({ data: node.data, links }, { sortLinks: false })
    }

    const v0 = toCidV0(await hashBlock(pbBytes, DAG_PB_CODEC))
    blocks.set(v0.toString(), pbBytes)
    const entry = { cid: v0, tsize: BigInt(pbBytes.length) + childrenSize }
    cache.set(key, entry)
    return entry
  }

  const root = await convert(dag.root)
  return { root: root.cid, blocks }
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
    put(cid: Cid, bytes: Uint8Array) {
      blocks.set(cid.toString(), bytes)
    },
  }
  let root: Cid | undefined
  const source = Object.entries(files).map(([path, content]) => ({
    path,
    content:
      typeof content === 'string' ? new TextEncoder().encode(content) : content,
  }))
  for await (const entry of importUnixfs(source, blockstore, {
    wrapWithDirectory: true,
    chunkSize: options.chunk ?? 1024,
    maxChildrenPerNode: options.width ?? 4,
    ...(options.shardAt != null && {
      shardSplitThresholdBytes: options.shardAt,
    }),
  })) {
    root = entry.cid
  }
  if (root == null) throw new Error('The importer wrote no root')
  const dag: Dag = { root, blocks }
  return options.legacy === true ? await toLegacyDag(dag) : dag
}

/**
 * The CID of one entry of a DAG's root directory, so a test can use a file
 * as a root of its own.
 *
 * @param dag - The DAG.
 * @param name - The entry's name.
 */
export async function childOf(dag: Dag, name: string): Promise<Cid> {
  const node = decodeNode(
    dag.root,
    dag.blocks.get(dag.root.toString()) as Uint8Array
  )
  const child = await lookup(reader(dag.blocks), node as DirectoryNode, name)
  if (child == null) throw new Error(`The DAG has no ${name}`)
  return child
}

/** The encrypted envelope and metadata produced by {@link sealFiles}. */
export interface SealedFiles {
  envelope: Uint8Array
  labels: Awaited<ReturnType<typeof encryptPlan>>['labels']
  dataSetMetadata: Record<string, string>
  commitment: string
}

/**
 * Encrypt an in-memory folder tree as a Filecoin Encryption Envelope owned by
 * `owner`. Every path in `tree` must start with the same root folder name.
 *
 * @param owner - The owner signer.
 * @param tree - Relative paths (under one root folder) to file contents.
 */
export async function sealFiles(
  owner: OwnerSigner,
  tree: Record<string, string | Uint8Array>
): Promise<SealedFiles> {
  const encoder = new TextEncoder()
  const paths = Object.keys(tree).sort()
  const name = (paths[0] as string).split('/')[0] as string
  const bytes = (rel: string): Uint8Array => {
    const value = tree[`${name}/${rel}`] as string | Uint8Array
    return typeof value === 'string' ? encoder.encode(value) : value
  }
  const source = {
    async *stream(path: string) {
      yield bytes(path)
    },
    read: (path: string, offset: number, length: number) =>
      Promise.resolve(bytes(path).slice(offset, offset + length)),
  }
  const plan = await planInnerCar(
    {
      type: 'directory',
      name,
      entries: paths.map((path) => {
        const rel = path.slice(name.length + 1)
        return { type: 'file' as const, path: rel, size: bytes(rel).length }
      }),
    },
    source
  )
  const result = await encryptPlan(plan, source, {
    credentials: { owner },
    dataSets: [],
  })
  return {
    envelope: await collect(result.envelope),
    labels: result.labels,
    dataSetMetadata: result.dataSetMetadata as Record<string, string>,
    commitment: result.dataSetMetadata['foc/kc'] as string,
  }
}

/**
 * Format an HTTP(S) origin as an IPFS multiaddr for delegated routing answers.
 *
 * @param origin - An `http:` or `https:` origin.
 */
export function multiaddr(origin: string): string {
  const { hostname, port, protocol } = new URL(origin)
  const scheme = protocol === 'https:' ? 'https' : 'http'
  const host = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? 'ip4' : 'dns'
  return `/${host}/${hostname}/tcp/${port || (scheme === 'https' ? 443 : 80)}/${scheme}`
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
  /** Serve requests without appearing in the router's provider list. */
  unlisted?: boolean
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
  /** Send the CAR header and then stall before the first block. */
  stall?: boolean
  /** Answer a block request with this many bytes of zeros. */
  flood?: number
}

/** A fake delegated router and trustless gateways over one or more DAGs. */
export interface FakeWeb {
  /** Answer a routing request on the shared end-to-end server. */
  route: (url: URL) => Response
  /** Resolve a provider request inside an MSW override. */
  serve: (args: { request: Request }) => Promise<Response>
  /** Routes to combine with per-test overrides. */
  handlers: RequestHandler[]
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
        blocks.get(cid.toString()) ?? blocks.get(toCidV1(cid).toString())
      if (bytes == null) throw new Error(`missing ${cid}`)
      return bytes
    },
  }) as unknown as Retrieval

/**
 * The blocks a trustless gateway sends for a CAR request, depth-first with
 * duplicates, or `undefined` when `path` does not resolve.
 */
async function carBlocks(
  blocks: Map<string, Uint8Array>,
  cid: Cid,
  path: string[],
  scope: string,
  range: [number, number] | undefined
): Promise<{ cid: Cid; bytes: Uint8Array }[] | undefined> {
  const get = reader(blocks)
  const block = async (id: Cid) => ({
    cid: id,
    bytes: await get.get(id),
  })
  const out: { cid: Cid; bytes: Uint8Array }[] = []
  let node: Node = decodeNode(cid, await get.get(cid))
  out.push(await block(cid))
  for (const name of path) {
    if (node.kind !== 'directory') return undefined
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
    for (const shard of seen) out.push(await block(shard))
    if (next == null) return undefined
    node = decodeNode(next, await get.get(next))
    out.push(await block(next))
  }
  if (scope === 'block') return out
  const shards = async (dir: DirectoryNode): Promise<void> => {
    if (dir.fanout == null) return
    const pad = (dir.fanout - 1).toString(16).length
    for (const link of dir.links) {
      if ((link.name ?? '').length !== pad) continue
      out.push(await block(link.hash))
      await shards(
        decodeNode(link.hash, await get.get(link.hash)) as DirectoryNode
      )
    }
  }
  const file = async (
    parent: Extract<Node, { kind: 'file' }>,
    base: number
  ): Promise<void> => {
    let position = base + parent.data.length
    for (const link of parent.links) {
      const at = position
      position += link.size
      if (range != null && (at + link.size <= range[0] || at > range[1]))
        continue
      out.push(await block(link.cid))
      const child = decodeNode(link.cid, await get.get(link.cid))
      if (child.kind === 'file') await file(child, at)
    }
  }
  if (node.kind === 'directory') await shards(node)
  else await file(node, 0)
  return out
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
  /** List the gateways advertised by this router. */
  const route = (url: URL) => {
    const lines = Object.keys(providers)
      .filter((origin) => !providers[origin]?.unlisted)
      .map((origin) =>
        JSON.stringify({
          Schema: 'peer',
          ID: `12D3Koo${new URL(origin).hostname}`,
          Addrs: [multiaddr(origin)],
          Protocols: ['transport-ipfs-gateway-http'],
        })
      )
    log.push({ origin: router, kind: 'routing', url: url.href, status: 200 })
    return new Response(`${lines.join('\n')}\n`, {
      headers: { 'content-type': 'application/x-ndjson' },
    })
  }
  const routing = http.get(
    `${router}/routing/v1/providers/:cid`,
    ({ request }) => route(new URL(request.url))
  )
  /** Serve raw blocks and CARs using the requested provider's behavior. */
  const serve = async ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    const behavior = providers[url.origin]
    if (!behavior) return Response.error()
    const { signal } = request
    const format = url.searchParams.get('format')
    const kind = format === 'car' ? 'car' : 'raw'
    const served = (status: number): void => {
      log.push({ origin: url.origin, kind, url: url.href, status })
    }
    if (behavior.delay != null)
      await new Promise((resolve) => setTimeout(resolve, behavior.delay))
    signal.throwIfAborted()
    if (behavior.down === true) {
      served(0)
      return Response.error()
    }
    const [, , cidText, ...rest] = url.pathname.split('/')
    const cid = parseCid(cidText ?? '')
    const path = rest.filter((part) => part !== '').map(decodeURIComponent)
    if (!blocks.has(cid.toString()) && !blocks.has(toCidV1(cid).toString())) {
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
      return new Response(
        new ReadableStream<Uint8Array>({
          /** Flush the headers so the client starts its idle timer. */
          start(controller) {
            controller.enqueue(encodeCarHeader([cid]))
          },
        }),
        {
          headers: { 'content-type': 'application/vnd.ipld.car; version=1' },
        }
      )
    }
    if (kind === 'raw') {
      const bytes = (blocks.get(cid.toString()) ??
        blocks.get(toCidV1(cid).toString())) as Uint8Array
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
      return Response.error()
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
    const sequence = await carBlocks(
      blocks,
      cid,
      path,
      url.searchParams.get('dag-scope') ?? 'all',
      range
    )
    if (sequence == null) {
      served(404)
      return new Response('path not found', { status: 404 })
    }
    const selected =
      behavior.cutAfter == null
        ? sequence
        : sequence.slice(0, behavior.cutAfter)
    const blocksToSend =
      behavior.corrupt === true
        ? selected.map((block) => ({
            cid: block.cid,
            bytes: damage(block.bytes),
          }))
        : selected
    const iterator = writeCar([cid], blocksToSend)
    served(200)
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await iterator.next()
          if (done === true) controller.close()
          else controller.enqueue(value)
        },
        async cancel() {
          await iterator.return()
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
  const gateways = Object.keys(providers).map((origin) =>
    http.get(`${origin}/ipfs/*`, serve)
  )
  const handlers = [routing, ...gateways]
  return { log, router, handlers, route, serve }
}

/** Read a stream to the end. */
export async function collect(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
