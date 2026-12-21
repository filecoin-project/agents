import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readCar } from '@filecoin-project/car'
import {
  type Cid,
  createCidV1,
  DAG_PB_CODEC,
  decodeDagPb,
  decodeUnixfs,
  encodeDagPb,
  encodeUnixfs,
  equalCidBytes,
  hashBlock,
  parseCid,
  RAW_CODEC,
  SHA256_CODE,
  toCidV0,
} from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { http } from 'msw'
import { test, vi } from 'vitest'
import { DFS_CAR_ACCEPT, downloadDag } from '../src/storage/dag.ts'
import { OutOfOrder, readRootFilePrefix } from '../src/storage/dag-root.ts'
import { describe as describeCid } from '../src/storage/pack.ts'
import { type Block, carResponse, carStream, dfsBlocks } from './dfs-car.ts'
import { packDirectory, packFile, tempDir } from './helpers.ts'
import { server } from './server.ts'

const SP_URL = 'https://sp.example/ipfs/root'

/** Create a small site with nested assets, a multi-chunk file and an empty dir. */
async function site(root: string): Promise<string> {
  const dir = join(root, 'site')
  await mkdir(join(dir, 'assets', 'img'), { recursive: true })
  await mkdir(join(dir, 'empty'))
  await writeFile(join(dir, 'index.html'), '<h1>hello</h1>')
  await writeFile(join(dir, 'assets', 'img', 'big.bin'), randomBytes(2_500_000))
  // Repeated chunks: the CAR stream sends each one every time it is linked.
  await writeFile(join(dir, 'zeros.bin'), Buffer.alloc(3 * 1024 * 1024 + 7))
  return dir
}

/** Pack a site and keep the path for tests that rearrange its blocks. */
async function packSite(root: string, dir: string) {
  const car = join(root, 'site.car')
  const { rootCid } = await packDirectory(dir, car)
  return { car, rootCid }
}

/** Serve one CAR at its root's gateway URL so concurrent downloads have separate routes. */
function serveCar(
  root: Cid,
  blocks: AsyncIterable<Block> | Iterable<Block>,
  contentType = DFS_CAR_ACCEPT
) {
  const url = `https://sp.example/ipfs/${root}`
  server.use(http.get(url, () => carResponse(root, blocks, contentType)))
  return url
}

/** Blocks of a CAR in its stored order. */
async function storedBlocks(car: string): Promise<Block[]> {
  const blocks: Block[] = []
  for await (const block of readCar(createReadStream(car))) {
    blocks.push(block)
  }
  return blocks
}

/**
 * Assert `promise` rejects with a CliError of `code`, and a message that
 * matches `pattern` when given.
 */
async function rejectsWith(
  promise: Promise<unknown>,
  code: string,
  pattern?: RegExp
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CliError, String(error))
    assert.equal(error.code, code, error.message)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

test('downloadDag extracts a folder from a depth-first CAR stream', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  const output = join(root, 'out')
  const url = serveCar(rootCid, dfsBlocks(car))
  const accepts: (string | null)[] = []
  server.use(
    http.get(url, ({ request }) => {
      accepts.push(request.headers.get('accept'))
    })
  )
  const result = await downloadDag({
    url,
    rootCid: rootCid.toString(),
    output,
  })
  assert.equal(result.kind, 'folder')
  assert.equal(result.files, 3)
  assert.equal(result.url, url)
  assert.equal(result.size, await treeSize(dir))
  assert.deepEqual(accepts, [DFS_CAR_ACCEPT])
  for (const path of ['index.html', 'assets/img/big.bin', 'zeros.bin']) {
    assert.deepEqual(
      await readFile(join(output, path)),
      await readFile(join(dir, path)),
      path
    )
  }
  assert.deepEqual(await readdir(join(output, 'empty')), [])
  await assertNoStaging(root)
})

test('downloadDag extracts a single file, raw or chunked', async () => {
  const root = await tempDir()
  for (const [name, size] of [
    ['small.txt', 100],
    ['large.bin', 2_200_000],
  ] as const) {
    const source = join(root, name)
    await writeFile(source, randomBytes(size))
    const car = join(root, `${name}.car`)
    const { rootCid } = await packFile(source, car)
    const output = join(root, `out-${name}`)
    const result = await downloadDag({
      url: serveCar(rootCid, dfsBlocks(car)),
      rootCid: rootCid.toString(),
      output,
    })
    assert.equal(result.kind, 'file')
    assert.equal(result.files, 1)
    assert.deepEqual(await readFile(output), await readFile(source))
  }
})

test('downloadDag extracts a HAMT-sharded directory', async () => {
  const root = await tempDir()
  const dir = join(root, 'many')
  await mkdir(dir)
  // 120 files with a lowered shard threshold produces a multi-level HAMT
  // without writing thousands of files to disk.
  const count = 120
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      writeFile(
        join(dir, `file-${String(i).padStart(3, '0')}.txt`),
        `content ${i}`
      )
    )
  )
  const car = join(root, 'many.car')
  const { rootCid } = await packDirectory(dir, car, {
    shardSplitThresholdBytes: 512,
  })
  const [first] = await storedBlocks(car)
  assert.ok(first && equalCidBytes(first.cid, rootCid))
  const unixfs = decodeUnixfs(decodeDagPb(first.bytes).data ?? new Uint8Array())
  assert.equal(unixfs.type, 'hamt-sharded-directory')

  const output = join(root, 'out')
  const result = await downloadDag({
    url: serveCar(rootCid, dfsBlocks(car)),
    rootCid: rootCid.toString(),
    output,
  })
  assert.equal(result.files, count)
  assert.equal((await readdir(output)).length, count)
  assert.equal(
    await readFile(join(output, 'file-077.txt'), 'utf8'),
    'content 77'
  )
})

test('downloadDag rejects a CAR in another order, such as leaves first', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  const blocks = (await storedBlocks(car)).reverse()
  const output = join(root, 'out')
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, blocks),
      rootCid: rootCid.toString(),
      output,
    }),
    'verification_failed'
  )
  await assert.rejects(stat(output))
  await assertNoStaging(root)
})

test('downloadDag rejects a block whose bytes do not match its CID', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  async function* tampered() {
    let i = 0
    for await (const block of dfsBlocks(car)) {
      if (i++ === 3) {
        const bytes = new Uint8Array(block.bytes)
        bytes[0] = (bytes[0] ?? 0) ^ 0xff
        yield { cid: block.cid, bytes }
      } else {
        yield block
      }
    }
  }
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, tampered()),
      rootCid: rootCid.toString(),
      output: join(root, 'out'),
    }),
    'verification_failed'
  )
})

test('downloadDag rejects a truncated stream and another root', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  async function* truncated() {
    let i = 0
    for await (const block of dfsBlocks(car)) {
      if (i++ === 5) return
      yield block
    }
  }
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, truncated()),
      rootCid: rootCid.toString(),
      output: join(root, 'out'),
    }),
    'verification_failed'
  )
  const other = await hashBlock(new Uint8Array([1]), RAW_CODEC)
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, dfsBlocks(car)),
      rootCid: other.toString(),
      output: join(root, 'out'),
    }),
    'verification_failed'
  )
})

test('downloadDag refuses entry names that leave the output', async () => {
  const root = await tempDir()
  const leaf = new TextEncoder().encode('owned')
  const leafCid = await hashBlock(leaf, RAW_CODEC)
  const dirBytes = encodeDagPb({
    data: encodeUnixfs({ type: 'directory' }),
    links: [{ hash: leafCid, name: '..', tsize: leaf.length }],
  })
  const dirCid = await hashBlock(dirBytes, DAG_PB_CODEC)
  const blocks = [
    { cid: dirCid, bytes: dirBytes },
    { cid: leafCid, bytes: leaf },
  ]
  await rejectsWith(
    downloadDag({
      url: serveCar(dirCid, blocks),
      rootCid: dirCid.toString(),
      output: join(root, 'out'),
    }),
    'unsafe_path'
  )
})

test('downloadDag maps a 404 and checks the response type', async () => {
  const root = await tempDir()
  const notIndexed = new CliError({ code: 'not_found', message: 'later' })
  // A download that never starts leaves a sibling partial path alone.
  await writeFile(join(root, 'out.filecoin-partial'), 'not ours')
  server.use(http.get(SP_URL, () => new Response(null, { status: 404 })))
  await assert.rejects(
    downloadDag({
      url: SP_URL,
      rootCid: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
      output: join(root, 'out'),
      notFound: () => notIndexed,
    }),
    (error) => error === notIndexed
  )
  assert.equal(
    await readFile(join(root, 'out.filecoin-partial'), 'utf8'),
    'not ours'
  )
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  await rejectsWith(
    downloadDag({
      url: serveCar(
        rootCid,
        dfsBlocks(car),
        'application/vnd.ipld.car;version=1;order=unk;dups=y'
      ),
      rootCid: rootCid.toString(),
      output: join(root, 'out'),
    }),
    'verification_failed'
  )
})

test('downloadDag refuses an existing or raced output without leaving staging', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  let fetches = 0
  server.use(
    http.get(SP_URL, () => {
      fetches++
      return Response.error()
    })
  )
  const existing = join(root, 'existing-dir')
  await mkdir(existing)
  await rejectsWith(
    downloadDag({
      url: SP_URL,
      rootCid: rootCid.toString(),
      output: existing,
    }),
    'output_exists'
  )
  assert.equal(fetches, 0)

  // A path created during the download is not replaced on publish.
  const raced = join(root, 'raced-dir')
  server.use(
    http.get(SP_URL, async () => {
      await mkdir(raced)
      return carResponse(rootCid, dfsBlocks(car))
    })
  )
  await rejectsWith(
    downloadDag({
      url: SP_URL,
      rootCid: rootCid.toString(),
      output: raced,
    }),
    'output_exists'
  )
  assert.deepEqual(await readdir(raced), [])
  await assertNoStaging(root)
})

test('downloadDag accepts a CIDv1 answer to a CIDv0 root', async () => {
  const root = await tempDir()
  const dir = await site(root)
  const { car, rootCid } = await packSite(root, dir)
  const result = await downloadDag({
    url: serveCar(rootCid, dfsBlocks(car)),
    rootCid: toCidV0(rootCid).toString(),
    output: join(root, 'out'),
  })
  assert.equal(result.kind, 'folder')
  assert.equal(result.files, 3)
})

/**
 * A folder full of repeats: two identical multi-chunk files, a file whose
 * 1 MiB chunks repeat, a small file identical to another, and a
 * subdirectory duplicated under another name.
 */
async function repeats(root: string): Promise<string> {
  const dir = join(root, 'repeats')
  const big = randomBytes(2_500_000)
  await mkdir(join(dir, 'sub', 'deep'), { recursive: true })
  await writeFile(join(dir, 'a.bin'), big)
  await writeFile(join(dir, 'b.bin'), big)
  await writeFile(join(dir, 'zeros.bin'), Buffer.alloc(4 * 1024 * 1024 + 5))
  await writeFile(join(dir, 'note.txt'), 'same')
  await writeFile(join(dir, 'sub', 'note.txt'), 'same')
  await writeFile(join(dir, 'sub', 'deep', 'c.bin'), randomBytes(1_200_000))
  await writeFile(join(dir, 'sub', 'deep', 'd.bin'), big)
  await mkdir(join(dir, 'copy', 'deep'), { recursive: true })
  for (const path of ['note.txt', 'deep/c.bin', 'deep/d.bin']) {
    await writeFile(
      join(dir, 'copy', path),
      await readFile(join(dir, 'sub', path))
    )
  }
  return dir
}

/** Relative paths of every file under `dir`, sorted. */
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort()
}

/** Total bytes of the files under `dir`. */
async function treeSize(dir: string): Promise<number> {
  let total = 0
  for (const path of await files(dir))
    total += (await stat(join(dir, path))).size
  return total
}

test('downloadDag rebuilds repeats a dups=n CAR sends once', async () => {
  const root = await tempDir()
  const dir = await repeats(root)
  const car = join(root, 'repeats.car')
  const { rootCid } = await packDirectory(dir, car)
  let once = 0
  for await (const _ of dfsBlocks(car, { dups: false })) once++
  let all = 0
  for await (const _ of dfsBlocks(car)) all++
  assert.ok(once < all, `dups=n sends ${once} of ${all} blocks`)

  for (const contentType of [
    'application/vnd.ipld.car;version=1;order=dfs;dups=n',
    'application/vnd.ipld.car',
  ]) {
    const output = join(root, `out-${once}-${contentType.length}`)
    const result = await downloadDag({
      url: serveCar(rootCid, dfsBlocks(car, { dups: false }), contentType),
      rootCid: rootCid.toString(),
      output,
    })
    const expected = await files(dir)
    assert.equal(result.files, expected.length)
    assert.equal(result.size, await treeSize(dir), 'repeats count once each')
    assert.deepEqual(await files(output), expected)
    for (const path of expected) {
      assert.deepEqual(
        await readFile(join(output, path)),
        await readFile(join(dir, path)),
        path
      )
    }
    assert.deepEqual(await readdir(join(output, 'copy', 'deep')), [
      'c.bin',
      'd.bin',
    ])
  }
})

test('downloadDag reads a dups=y CAR of repeats without rebuilding', async () => {
  const root = await tempDir()
  const dir = await repeats(root)
  const car = join(root, 'repeats.car')
  const { rootCid } = await packDirectory(dir, car)
  const output = join(root, 'out')
  const result = await downloadDag({
    url: serveCar(rootCid, dfsBlocks(car)),
    rootCid: rootCid.toString(),
    output,
  })
  assert.equal(result.files, (await files(dir)).length)
  assert.equal(result.size, await treeSize(dir))
  assert.deepEqual(
    await readFile(join(output, 'zeros.bin')),
    await readFile(join(dir, 'zeros.bin'))
  )
})

test('downloadDag rejects a CAR that declares dups=y but leaves repeats out', async () => {
  const root = await tempDir()
  const dir = await repeats(root)
  const car = join(root, 'repeats.car')
  const { rootCid } = await packDirectory(dir, car)
  const output = join(root, 'out')
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, dfsBlocks(car, { dups: false })),
      rootCid: rootCid.toString(),
      output,
    }),
    'verification_failed'
  )
  await assertNoStaging(root)
})

/** Assert that no `.filecoin-partial-*` staging directory remains in `dir`. */
async function assertNoStaging(dir: string): Promise<void> {
  const leftover = (await readdir(dir)).filter((name) =>
    name.startsWith('.filecoin-partial-')
  )
  assert.deepEqual(leftover, [])
}

const RAW_ROOT = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'

test('downloadDag maps CarError to verification_failed and aborts the fetch', {
  timeout: 10_000,
}, async () => {
  const root = await tempDir()
  const output = join(root, 'out')
  // CARv2 pragma triggers CarError immediately; stream then stalls until aborted.
  const pragma = Uint8Array.from([
    0x0a,
    0xa1,
    0x67,
    ...new TextEncoder().encode('version'),
    0x02,
  ])
  let requestSignal: AbortSignal | undefined
  server.use(
    http.get(SP_URL, ({ request }) => {
      requestSignal = request.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(pragma)
          request.signal.addEventListener('abort', () => controller.close(), {
            once: true,
          })
        },
      })
      return new Response(stream, {
        headers: { 'content-type': DFS_CAR_ACCEPT },
      })
    })
  )

  await rejectsWith(
    downloadDag({ url: SP_URL, rootCid: RAW_ROOT, output }),
    'verification_failed',
    /Invalid CAR version: 2 \(expected 1\)/
  )
  await vi.waitFor(() =>
    assert.ok(requestSignal?.aborted, 'the request is aborted')
  )
  await assert.rejects(stat(output))
  await assertNoStaging(root)
})

test('downloadDag propagates a response stream error and removes staging', async () => {
  const root = await tempDir()
  const output = join(root, 'out')
  const reset = new Error('connection reset')
  // MSW turns a broken server stream into EOF. Fail the client stream on read.
  const body = new ReadableStream<Uint8Array>(
    {
      /** Fail only after downloadDag has prepared the staging directory. */
      async pull(controller) {
        assert.ok(
          (await readdir(root)).some((name) =>
            name.startsWith('.filecoin-partial-')
          )
        )
        controller.error(reset)
      },
    },
    { highWaterMark: 0 }
  )
  await assert.rejects(
    downloadDag({
      url: SP_URL,
      rootCid: RAW_ROOT,
      output,
      fetch: async () =>
        new Response(body, { headers: { 'content-type': DFS_CAR_ACCEPT } }),
    }),
    (error) => error === reset
  )
  await assert.rejects(stat(output), { code: 'ENOENT' })
  await assertNoStaging(root)
})

test('downloadDag cleans up staging when a download is cancelled mid-stream', async () => {
  const root = await tempDir()
  const output = join(root, 'out')
  const stop = new AbortController()
  server.use(
    http.get(SP_URL, ({ request }) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(0x3a))
          request.signal.addEventListener('abort', () => controller.close(), {
            once: true,
          })
        },
      })
      return new Response(body, { headers: { 'content-type': DFS_CAR_ACCEPT } })
    })
  )
  const pending = assert.rejects(
    downloadDag({
      url: SP_URL,
      rootCid: RAW_ROOT,
      output,
      signal: stop.signal,
    }),
    { name: 'AbortError' }
  )
  try {
    await vi.waitFor(async () => {
      assert.ok(
        (await readdir(root)).some((name) =>
          name.startsWith('.filecoin-partial-')
        )
      )
    })
  } finally {
    stop.abort()
  }
  await pending
  await assert.rejects(stat(output))
  await assertNoStaging(root)
})

test('concurrent plain downloadDag calls stage separately and never overwrite each other', async () => {
  const root = await tempDir()
  const fileA = join(root, 'a.txt')
  const fileB = join(root, 'b.txt')
  await writeFile(fileA, 'content-from-download-A')
  await writeFile(fileB, 'content-from-download-B-longer')
  const carA = join(root, 'a.car')
  const carB = join(root, 'b.car')
  const packedA = await packFile(fileA, carA)
  const packedB = await packFile(fileB, carB)
  const output = join(root, 'shared-output.txt')

  const results = await Promise.allSettled([
    downloadDag({
      url: serveCar(packedA.rootCid, dfsBlocks(carA)),
      rootCid: packedA.rootCid.toString(),
      output,
    }),
    downloadDag({
      url: serveCar(packedB.rootCid, dfsBlocks(carB)),
      rootCid: packedB.rootCid.toString(),
      output,
    }),
  ])
  const fulfilled = results.filter((r) => r.status === 'fulfilled')
  const rejected = results.filter((r) => r.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.equal(
    ((rejected[0] as PromiseRejectedResult).reason as { code?: string }).code,
    'output_exists'
  )
  const winner = (fulfilled[0] as PromiseFulfilledResult<{ size: number }>)
    .value
  const bytes = await readFile(output, 'utf8')
  assert.equal(bytes.length, winner.size)
  assert.ok(
    bytes === 'content-from-download-A' ||
      bytes === 'content-from-download-B-longer'
  )
  await assertNoStaging(root)
})

test('describe prints short CIDs verbatim and summarizes CIDs over 128 bytes', () => {
  const normal = parseCid(RAW_ROOT)
  assert.equal(describeCid(normal), RAW_ROOT)
  const oversized = createCidV1(RAW_CODEC, new Uint8Array(200), SHA256_CODE)
  assert.equal(
    describeCid(oversized),
    `a ${oversized.bytes.length}-byte CID with codec 0x55`
  )
})

test('downloadDag refuses a file whose link count and blockSizes length differ', async () => {
  const root = await tempDir()
  const leafBytes = new Uint8Array([1, 2])
  const leafCid = await hashBlock(leafBytes, RAW_CODEC)
  const fileBytes = encodeDagPb({
    data: encodeUnixfs({
      type: 'file',
      fileSize: 2n,
      blockSizes: [1n, 1n],
    }),
    links: [{ hash: leafCid, name: '', tsize: 2n }],
  })
  const fileCid = await hashBlock(fileBytes, DAG_PB_CODEC)
  const output = join(root, 'out')
  await rejectsWith(
    downloadDag({
      url: serveCar(fileCid, [
        { cid: fileCid, bytes: fileBytes },
        { cid: leafCid, bytes: leafBytes },
      ]),
      rootCid: fileCid.toString(),
      output,
    }),
    'verification_failed',
    /has 1 links, but 2 block sizes/
  )
  await assert.rejects(stat(output))
})

test('downloadDag with decrypt writes a plain root file as it is, rebuilding repeats', async () => {
  const root = await tempDir()
  const file = join(root, 'zeros.bin')
  // Every 1 MiB leaf is the same block, so a dups=n CAR sends it once.
  await writeFile(file, Buffer.alloc(3 * 1024 * 1024 + 7))
  const car = join(root, 'zeros.car')
  const { rootCid } = await packFile(file, car)
  const output = join(root, 'out.bin')
  const result = await downloadDag({
    url: serveCar(
      rootCid,
      dfsBlocks(car, { dups: false }),
      'application/vnd.ipld.car;version=1;order=dfs;dups=n'
    ),
    rootCid: rootCid.toString(),
    output,
    decrypt: {
      mode: 'detect',
      open: () => assert.fail('A plain file is not decrypted.'),
    },
  })
  assert.equal(result.encrypted, undefined)
  assert.equal(result.output, output)
  assert.deepEqual(await readFile(output), await readFile(file))
})

test('downloadDag with decrypt required refuses a folder root', async () => {
  const root = await tempDir()
  const { car, rootCid } = await packSite(root, await site(root))
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, dfsBlocks(car)),
      rootCid: rootCid.toString(),
      output: join(root, 'out'),
      decrypt: {
        mode: 'strict',
        open: () => assert.fail('A folder is not an envelope.'),
      },
    }),
    'verification_failed',
    /a folder, not one encrypted file/
  )
  assert.deepEqual(await readdir(root), ['site', 'site.car'])
})

test('downloadDag reports the decryption error when the decryption fails first', async () => {
  const root = await tempDir()
  const file = join(root, 'big.bin')
  await writeFile(file, randomBytes(3_000_000))
  const car = join(root, 'big.car')
  const { rootCid } = await packFile(file, car)
  const refused = new CliError({ code: 'grant_required', message: 'no Grant' })
  let read = 0
  await rejectsWith(
    downloadDag({
      url: serveCar(rootCid, dfsBlocks(car)),
      rootCid: rootCid.toString(),
      output: join(root, 'out'),
      decrypt: {
        mode: 'strict',
        open: async (envelope) => {
          // Read one chunk, then fail while the download goes on.
          const reader = envelope.getReader()
          read += (await reader.read()).value?.length ?? 0
          throw refused
        },
      },
    }),
    'grant_required'
  )
  assert.ok(read > 0)
  assert.deepEqual((await readdir(root)).sort(), ['big.bin', 'big.car'])
})

test('readRootFilePrefix verifies blocks and aborts the fetch when read cancels', async () => {
  const root = await tempDir()
  const source = join(root, 'big.bin')
  const payload = randomBytes(2_500_000)
  await writeFile(source, payload)
  const car = join(root, 'big.car')
  const { rootCid } = await packFile(source, car)
  const blocks: Block[] = []
  for await (const block of dfsBlocks(car)) blocks.push(block)
  assert.ok(blocks.length >= 4)

  let requestSignal: AbortSignal | undefined
  server.use(
    http.get(SP_URL, ({ request }) => {
      requestSignal = request.signal
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Hold the rest of the response open until the reader cancels.
          request.signal.addEventListener('abort', () => controller.close(), {
            once: true,
          })
          for await (const chunk of carStream(rootCid, blocks.slice(0, 2))) {
            controller.enqueue(chunk)
          }
        },
      })
      return new Response(body, { headers: { 'content-type': DFS_CAR_ACCEPT } })
    })
  )

  const { value } = await readRootFilePrefix({
    url: SP_URL,
    rootCid: rootCid.toString(),
    requireCarType: true,
    read: async (envelope) => {
      const reader = envelope.getReader()
      const first = await reader.read()
      await reader.cancel()
      return first.value
    },
  })
  assert.ok(value && value.length > 0)
  assert.deepEqual(value, new Uint8Array(payload.subarray(0, value.length)))
  await vi.waitFor(() =>
    assert.ok(requestSignal?.aborted, 'fetch signal aborted on cancel')
  )

  // Rejects a tampered block whose bytes do not match its CID.
  const tampered = blocks.map((block, index) => {
    if (index !== 1) return block
    const bytes = new Uint8Array(block.bytes)
    bytes[0] = (bytes[0] ?? 0) ^ 1
    return { cid: block.cid, bytes }
  })
  await rejectsWith(
    readRootFilePrefix({
      url: serveCar(rootCid, tampered),
      rootCid: rootCid.toString(),
      requireCarType: true,
      read: async (envelope) => {
        const reader = envelope.getReader()
        await reader.read()
      },
    }),
    'verification_failed'
  )
})

test('readRootFilePrefix throws OutOfOrder for non-DFS CARs and calls notFile for folders', async () => {
  const root = await tempDir()
  const source = join(root, 'big.bin')
  await writeFile(source, randomBytes(1_500_000))
  const car = join(root, 'big.car')
  const { rootCid } = await packFile(source, car)
  const reversed = (await storedBlocks(car)).reverse()

  await assert.rejects(
    readRootFilePrefix({
      url: serveCar(rootCid, reversed, 'application/octet-stream'),
      rootCid: rootCid.toString(),
      requireCarType: false,
      read: async (envelope) => {
        const reader = envelope.getReader()
        await reader.read()
      },
    }),
    OutOfOrder
  )

  const dir = await site(root)
  const { car: dirCar, rootCid: dirRoot } = await packSite(root, dir)
  const notFileErr = new CliError({
    code: 'decrypt_failed',
    message: 'not a file',
  })
  await assert.rejects(
    readRootFilePrefix({
      url: serveCar(dirRoot, dfsBlocks(dirCar)),
      rootCid: dirRoot.toString(),
      requireCarType: true,
      notFile: () => notFileErr,
      read: async (envelope) => {
        const reader = envelope.getReader()
        await reader.read()
      },
    }),
    (error) => error === notFileErr
  )
})
