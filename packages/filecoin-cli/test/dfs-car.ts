import { readFile } from 'node:fs/promises'
import { decodeCar, writeCar } from '@filecoin-project/car'
import { type Cid, DAG_PB_CODEC, decodeDagPb } from '@filecoin-project/unixfs'

/** A block of a CAR stream. */
export type Block = { cid: Cid; bytes: Uint8Array }

/**
 * Read the blocks of a CAR at `carPath` depth-first from the root, parent
 * before children, links in order. By default every repeated block is sent
 * again, as Curio's `/ipfs` endpoint (frisbii) does. With `dups: false`,
 * each block comes once, where the walk first meets it, as Kubo's
 * `dag export` writes it.
 *
 * @see https://github.com/ipld/frisbii
 */
export async function* dfsBlocks(
  carPath: string,
  { dups = true }: { dups?: boolean } = {}
): AsyncGenerator<Block> {
  const { roots, blocks } = decodeCar(await readFile(carPath))
  const [root] = roots
  if (!root) throw new Error('CAR has no root.')
  const byCid = new Map<string, Uint8Array>()
  for (const block of blocks) {
    byCid.set(block.cid.toString(), block.bytes)
  }
  const stack = [root]
  const seen = new Set<string>()
  for (let cid = stack.pop(); cid; cid = stack.pop()) {
    // A repeat's children are repeats too, so the whole subtree is skipped.
    if (!dups && seen.has(cid.toString())) continue
    seen.add(cid.toString())
    const bytes = byCid.get(cid.toString())
    if (!bytes) throw new Error(`Block ${cid} missing from CAR.`)
    yield { cid, bytes }
    if (cid.code === DAG_PB_CODEC) {
      const links = decodeDagPb(bytes).links
      for (const link of [...links].reverse()) {
        stack.push(link.hash)
      }
    }
  }
}

/** Encode blocks as a CARv1 stream with `root` in its header. */
export async function* carStream(
  root: Cid,
  blocks: AsyncIterable<Block> | Iterable<Block>
): AsyncGenerator<Uint8Array> {
  yield* writeCar([root], blocks)
}

/**
 * A `fetch` that answers every request with `body` as a depth-first CAR,
 * the way Curio's `/ipfs` endpoint does, and records the `Accept` header.
 * The response stream errors when the request's signal aborts.
 */
export function carFetch(
  body: () => AsyncIterable<Uint8Array>,
  init: { status?: number; contentType?: string } = {}
): typeof fetch & { accepts: (string | null)[] } {
  const accepts: (string | null)[] = []
  const fn = async (_input: RequestInfo | URL, request?: RequestInit) => {
    accepts.push(new Headers(request?.headers).get('accept'))
    const status = init.status ?? 200
    if (status !== 200) return new Response(null, { status })
    // Read the whole body first, so no producer outlives a failed test.
    const chunks: Uint8Array[] = []
    for await (const chunk of body()) chunks.push(chunk)
    const signal = request?.signal
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener('abort', () => controller.error(signal.reason))
      },
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk) controller.enqueue(chunk)
        else controller.close()
      },
    })
    return new Response(stream, {
      headers: {
        'content-type':
          init.contentType ??
          'application/vnd.ipld.car;version=1;order=dfs;dups=y',
      },
    })
  }
  return Object.assign(fn, { accepts }) as typeof fetch & {
    accepts: (string | null)[]
  }
}
