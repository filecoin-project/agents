import { readFile } from 'node:fs/promises'
import { decodeCar, writeCar } from '@filecoin-project/car'
import { type Cid, DAG_PB_CODEC, decodeDagPb } from '@filecoin-project/unixfs'
import { http } from 'msw'
import { DFS_CAR_ACCEPT, downloadDag } from '../src/storage/dag.ts'
import { server } from './server.ts'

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

/** Stream the gateway's CAR and stop producing chunks when the request is cancelled. */
export function carResponse(
  root: Cid,
  blocks: AsyncIterable<Block> | Iterable<Block>,
  contentType = DFS_CAR_ACCEPT
) {
  const chunks = carStream(root, blocks)
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next()
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
    async cancel() {
      await chunks.return(undefined)
    },
  })
  return new Response(body, { headers: { 'content-type': contentType } })
}

/** Extract a stored CAR via the provider's /public route, preserving its original block order. */
export function extractCar(carPath: string, rootCid: string, output: string) {
  const url = `https://sp.example/public/${rootCid}`
  server.use(
    http.get(
      url,
      async () =>
        new Response(await readFile(carPath), {
          headers: {
            'content-type':
              'application/vnd.ipld.car;version=1;order=dfs;dups=n',
          },
        })
    )
  )
  return downloadDag({ url, rootCid, output })
}
