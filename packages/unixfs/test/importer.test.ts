import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type ImportCandidate as RefCandidate,
  type ImporterOptions as RefOptions,
  importer as refImporter,
} from 'ipfs-unixfs-importer'
import { fixedSize } from 'ipfs-unixfs-importer/chunker'
import { balanced } from 'ipfs-unixfs-importer/layout'
import { type Cid, DAG_PB_CODEC, hashBlock, RAW_CODEC } from '../src/cid.ts'
import { decodeDagPb } from '../src/dag-pb.ts'
import { UnixFSError } from '../src/errors.ts'
import {
  type ImportCandidate,
  type ImportOptions,
  importBytes,
  importDirectory,
  importFile,
  importUnixfs,
  type LeafImporter,
} from '../src/importer.ts'
import { decodeUnixfs } from '../src/unixfs.ts'

function pattern(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length)
  let x = seed >>> 0
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0
    out[i] = x >>> 24
  }
  return out
}

/**
 * Run both our importer and `ipfs-unixfs-importer` (profile `unixfs-v1-2025`)
 * and assert identical root CID and identical bytes for every block reachable
 * from the root.
 */
async function assertParity(
  oursCandidates: ImportCandidate[],
  refCandidates: RefCandidate[],
  oursOptions: ImportOptions = {},
  refOptions: RefOptions = {}
): Promise<{ root: Cid; blocks: Map<string, Uint8Array> }> {
  const oursBlocks = new Map<string, Uint8Array>()
  const oursStore = {
    put(cid: Cid, bytes: Uint8Array) {
      oursBlocks.set(cid.toString(), bytes)
    },
  }
  let oursRoot: Cid | undefined
  for await (const entry of importUnixfs(
    oursCandidates,
    oursStore,
    oursOptions
  )) {
    oursRoot = entry.cid
  }

  const refBlocks = new Map<string, Uint8Array>()
  const refStore = {
    put(cid: { toString(): string }, bytes: Uint8Array) {
      refBlocks.set(cid.toString(), bytes)
      return cid
    },
  }
  let refRoot: string | undefined
  for await (const entry of refImporter(refCandidates, refStore as never, {
    profile: 'unixfs-v1-2025',
    ...refOptions,
  })) {
    refRoot = entry.cid.toString()
  }

  assert.ok(oursRoot, 'our importer produced no root')
  assert.ok(refRoot, 'reference importer produced no root')
  assert.equal(oursRoot.toString(), refRoot, 'root CID mismatch')

  // Verify every reachable block matches byte-for-byte.
  const visited = new Set<string>()
  const queue = [oursRoot.toString()]
  while (queue.length > 0) {
    const key = queue.shift() as string
    if (visited.has(key)) continue
    visited.add(key)
    const oursBytes = oursBlocks.get(key)
    const refBytes = refBlocks.get(key)
    assert.ok(oursBytes, `missing block ${key} in ours`)
    assert.ok(refBytes, `missing block ${key} in ref`)
    assert.deepEqual(oursBytes, refBytes, `block bytes mismatch for ${key}`)
    if (key.startsWith('bafy')) {
      const node = decodeDagPb(oursBytes)
      for (const link of node.links) {
        queue.push(link.hash.toString())
      }
    }
  }

  return { root: oursRoot, blocks: oursBlocks }
}

describe('unixfs-v1-2025 importer parity with ipfs-unixfs-importer', () => {
  it('matches on empty, single-chunk, exact-chunk, and multi-chunk files (buffer and async stream)', async () => {
    const chunkSize = 1024
    for (const size of [
      0,
      1,
      500,
      chunkSize,
      chunkSize + 1,
      chunkSize * 3 + 77,
    ]) {
      const data = pattern(size, size + 1)
      await assertParity(
        [{ path: 'f.bin', content: data }],
        [{ path: 'f.bin', content: data }],
        { chunkSize },
        { chunker: fixedSize({ chunkSize }) }
      )
      const stream = async function* (): AsyncGenerator<Uint8Array> {
        for (let i = 0; i < data.length; i += 137) {
          await Promise.resolve()
          yield data.subarray(i, Math.min(i + 137, data.length))
        }
      }
      await assertParity(
        [{ path: 'f.bin', content: stream() }],
        [{ path: 'f.bin', content: data }],
        { chunkSize },
        { chunker: fixedSize({ chunkSize }) }
      )
    }
  })

  it('matches on default 1 MiB chunking across 1 MiB boundary', async () => {
    const data = pattern(1_048_576 + 17, 42)
    await assertParity(
      [{ path: 'big.bin', content: data }],
      [{ path: 'big.bin', content: data }]
    )
  })

  it('matches on multi-level balanced file trees at every width boundary', async () => {
    const chunkSize = 64
    const maxChildren = 4
    // Covers 1, 2, W, W+1, W^2-1, W^2, W^2+1, W^3+1 leaves
    for (const leaves of [1, 2, 4, 5, 15, 16, 17, 65]) {
      const data = pattern(leaves * chunkSize - 3, leaves)
      await assertParity(
        [{ path: 'tree.bin', content: data }],
        [{ path: 'tree.bin', content: data }],
        { chunkSize, maxChildrenPerNode: maxChildren },
        {
          chunker: fixedSize({ chunkSize }),
          layout: balanced({ maxChildrenPerNode: maxChildren }),
        }
      )
    }
  })

  it('matches on files with mode and mtime (single-leaf and multi-chunk)', async () => {
    const mtime = { secs: 1_700_000_000n, nsecs: 500_000_000 }
    const small = pattern(20, 7)
    await assertParity(
      [{ path: 'a.txt', content: small, mode: 0o600, mtime }],
      [{ path: 'a.txt', content: small, mode: 0o600, mtime }]
    )
    const multi = pattern(300, 8)
    await assertParity(
      [{ path: 'b.txt', content: multi, mode: 0o644, mtime: { secs: -10n } }],
      [{ path: 'b.txt', content: multi, mode: 0o644, mtime: { secs: -10n } }],
      { chunkSize: 100 },
      { chunker: fixedSize({ chunkSize: 100 }) }
    )
  })

  it('matches on flat directories, nested folders, empty folders, and wrapWithDirectory', async () => {
    const entries: ImportCandidate[] = [
      { path: 'root/empty' },
      { path: 'root/a.txt', content: pattern(10, 1) },
      { path: 'root/sub/b.txt', content: pattern(300, 2) },
      { path: 'root/sub/dup.txt', content: pattern(10, 1) },
      { path: 'root/🚀.txt', content: pattern(5, 3) },
      { path: 'root/\uFF00.txt', content: pattern(5, 4) },
    ]
    const refEntries: RefCandidate[] = entries.map((e) => ({ ...e }))

    await assertParity(
      entries,
      refEntries,
      { chunkSize: 128 },
      { chunker: fixedSize({ chunkSize: 128 }) }
    )
    await assertParity(
      entries,
      refEntries,
      { chunkSize: 128, wrapWithDirectory: true },
      { chunker: fixedSize({ chunkSize: 128 }), wrapWithDirectory: true }
    )
  })

  it('matches byte-for-byte on HAMT-sharded directories right across the split boundary and with deep collisions', async () => {
    // Low threshold (600 bytes) triggers sharding around ~10 files.
    const makeFiles = (count: number): ImportCandidate[] =>
      Array.from({ length: count }, (_, i) => ({
        path: `dir/entry-${i}-${'x'.repeat(20)}.txt`,
        content: new TextEncoder().encode(`payload-${i}`),
      }))

    // Below threshold (flat)
    const flatFiles = makeFiles(5)
    const flat = await assertParity(
      flatFiles,
      flatFiles.map((f) => ({ ...f })),
      { shardSplitThresholdBytes: 600 },
      { shardSplitThresholdBytes: 600 }
    )
    const flatRootPb = decodeDagPb(
      flat.blocks.get(flat.root.toString()) as Uint8Array
    )
    assert.equal(decodeUnixfs(flatRootPb.data as Uint8Array).type, 'directory')

    // Above threshold with 400 entries (guaranteed multi-level HAMT collisions!)
    const shardedFiles = makeFiles(400)
    const sharded = await assertParity(
      shardedFiles,
      shardedFiles.map((f) => ({ ...f })),
      { shardSplitThresholdBytes: 600 },
      { shardSplitThresholdBytes: 600 }
    )
    const shardRootPb = decodeDagPb(
      sharded.blocks.get(sharded.root.toString()) as Uint8Array
    )
    const shardRootUfs = decodeUnixfs(shardRootPb.data as Uint8Array)
    assert.equal(shardRootUfs.type, 'hamt-sharded-directory')
    assert.equal(shardRootUfs.fanout, 256n)
    assert.equal(shardRootUfs.hashType, 0x22n)
    // Verify at least one sub-shard exists (collision split worked and matched!)
    const hasSubShard = shardRootPb.links.some(
      (l) => (l.name ?? '').length === 2
    )
    assert.equal(hasSubShard, true)
  })

  it('matches at the default 256 KiB HAMT split threshold (2,500 long-named files)', async () => {
    const files: ImportCandidate[] = Array.from({ length: 2500 }, (_, i) => ({
      path: `big/file-${i}-${'x'.repeat(100)}.txt`,
      content: new TextEncoder().encode(`${i}`),
    }))
    const { root, blocks } = await assertParity(
      files,
      files.map((f) => ({ ...f })),
      { wrapWithDirectory: true },
      { wrapWithDirectory: true }
    )
    const wrapperPb = decodeDagPb(blocks.get(root.toString()) as Uint8Array)
    const bigCid = wrapperPb.links[0]?.hash.toString() as string
    const bigPb = decodeDagPb(blocks.get(bigCid) as Uint8Array)
    assert.equal(
      decodeUnixfs(bigPb.data as Uint8Array).type,
      'hamt-sharded-directory'
    )
  })
})

describe('importer fixes and ergonomics', () => {
  it('keeps children when a directory is listed after them (fixes js-ipfs-unixfs#509)', async () => {
    const blocks = new Map<string, Uint8Array>()
    const store = {
      put(cid: Cid, bytes: Uint8Array) {
        blocks.set(cid.toString(), bytes)
      },
    }
    const content = new TextEncoder().encode('hello')
    const results: string[] = []
    let root: Cid | undefined
    for await (const entry of importUnixfs(
      [
        { path: 'dir/sub/file.txt', content },
        { path: 'dir/sub', mode: 0o700 },
        { path: 'dir', mode: 0o750 },
      ],
      store
    )) {
      results.push(entry.path)
      root = entry.cid
    }
    assert.ok(root)
    assert.deepEqual(results, ['dir/sub/file.txt', 'dir/sub', 'dir'])
    // Zero orphan empty directory blocks! Only file + sub + dir = 3 blocks.
    assert.equal(blocks.size, 3)

    const dirPb = decodeDagPb(blocks.get(root.toString()) as Uint8Array)
    assert.equal(decodeUnixfs(dirPb.data as Uint8Array).mode, 0o750)
    assert.equal(dirPb.links.length, 1)
    assert.equal(dirPb.links[0]?.name, 'sub')

    const subPb = decodeDagPb(
      blocks.get(dirPb.links[0].hash.toString()) as Uint8Array
    )
    assert.equal(decodeUnixfs(subPb.data as Uint8Array).mode, 0o700)
    assert.equal(subPb.links[0]?.name, 'file.txt')
  })

  it('splits paths strictly on / without backslash escaping', async () => {
    const blocks = new Map<string, Uint8Array>()
    const store = {
      put(cid: Cid, bytes: Uint8Array) {
        blocks.set(cid.toString(), bytes)
      },
    }
    let root: Cid | undefined
    for await (const entry of importUnixfs(
      [{ path: 'weird\\/file.txt', content: new Uint8Array([1]) }],
      store
    )) {
      root = entry.cid
    }
    assert.ok(root)
    const rootPb = decodeDagPb(blocks.get(root.toString()) as Uint8Array)
    assert.equal(rootPb.links[0]?.name, 'file.txt')
  })

  it('rejects file/directory path conflicts explicitly', async () => {
    const store = { put: () => undefined }
    await assert.rejects(
      async () => {
        for await (const _ of importUnixfs(
          [
            { path: 'a', content: new Uint8Array([1]) },
            { path: 'a/b', content: new Uint8Array([2]) },
          ],
          store
        )) {
          // consume
        }
      },
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'path-conflict'
    )
  })

  it('cancels active sibling streams promptly on failure or AbortSignal', async () => {
    let siblingClosed = false
    let releaseSecond: (() => void) | undefined
    const blockingStream: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let sent = false
        return {
          async next() {
            if (!sent) {
              sent = true
              return { value: new Uint8Array([1, 2, 3]), done: false }
            }
            return await new Promise<IteratorResult<Uint8Array>>((resolve) => {
              releaseSecond = () => resolve({ value: undefined, done: true })
            })
          },
          return() {
            siblingClosed = true
            releaseSecond?.()
            return Promise.resolve({ value: undefined, done: true as const })
          },
        }
      },
    }
    const failingStream = async function* (): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield new Uint8Array([4])
      throw new Error('disk read failed')
    }
    const store = { put: () => undefined }

    await assert.rejects(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'd/a.bin', content: failingStream() },
          { path: 'd/b.bin', content: blockingStream },
        ],
        store,
        { fileImportConcurrency: 2 }
      )) {
        // consume
      }
    }, /disk read failed/)
    assert.equal(siblingClosed, true)

    // AbortSignal cancels cleanly too
    const ac = new AbortController()
    let abortedClosed = false
    const slow: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let count = 0
        return {
          next() {
            count++
            if (count === 1)
              return Promise.resolve({
                value: new Uint8Array([1]),
                done: false as const,
              })
            ac.abort(new Error('user cancelled'))
            return Promise.resolve({
              value: new Uint8Array([2]),
              done: false as const,
            })
          },
          return() {
            abortedClosed = true
            return Promise.resolve({ value: undefined, done: true as const })
          },
        }
      },
    }
    await assert.rejects(
      () => importBytes(slow, store, { signal: ac.signal }),
      /user cancelled/
    )
    assert.equal(abortedClosed, true)
  })

  it('copies streamed chunks (including reused Node Buffers) so stored leaves always match their CIDs', async () => {
    const alloc =
      typeof Buffer === 'undefined'
        ? (size: number) => new Uint8Array(size)
        : (size: number) => Buffer.alloc(size)
    const reused = alloc(64)
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 8; i++) {
        await Promise.resolve()
        reused.fill(i + 1)
        yield reused
      }
    }
    const expected = new Uint8Array(64 * 8)
    for (let i = 0; i < 8; i++) expected.fill(i + 1, i * 64, (i + 1) * 64)

    const blocks = new Map<string, Uint8Array>()
    const store = {
      async put(cid: Cid, bytes: Uint8Array) {
        // Yield a tick so concurrent writes expose shared backing buffers.
        await Promise.resolve()
        blocks.set(cid.toString(), bytes)
      },
    }
    const fromStream = await importBytes(chunks(), store, {
      chunkSize: 64,
      blockWriteConcurrency: 4,
    })
    for (const [key, bytes] of blocks) {
      if (key.startsWith('bafk')) {
        const rehashed = await hashBlock(bytes, RAW_CODEC)
        assert.equal(rehashed.toString(), key)
      }
    }
    const fromBuf = await importBytes(expected, store, { chunkSize: 64 })
    assert.equal(fromStream.cid.toString(), fromBuf.cid.toString())
  })

  it('does not retain a 1 MiB backing buffer on small or final streamed chunks', async () => {
    const blocks = new Map<string, Uint8Array>()
    const store = {
      put(cid: Cid, bytes: Uint8Array) {
        blocks.set(cid.toString(), bytes)
      },
    }
    const smallStream = async function* (): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield new Uint8Array([1, 2, 3, 4, 5])
    }
    const small = await importBytes(smallStream(), store)
    const smallBytes = blocks.get(small.cid.toString())
    assert.ok(smallBytes)
    assert.equal(smallBytes.length, 5)
    assert.equal(smallBytes.buffer.byteLength, 5)

    // Multi-chunk streamed file whose final chunk is 7 bytes
    const tailStream = async function* (): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield new Uint8Array(100)
      yield new Uint8Array(7)
    }
    blocks.clear()
    await importBytes(tailStream(), store, { chunkSize: 64 })
    const rawSizes = [...blocks.entries()]
      .filter(([k]) => k.startsWith('bafk'))
      .map(([, v]) => [v.length, v.buffer.byteLength])
      .sort((a, b) => (a[0] as number) - (b[0] as number))
    assert.deepEqual(rawSizes, [
      [43, 43],
      [64, 64],
    ])
  })

  it('cancels sibling streams and candidate generators on early break, out-of-order rejection, and hung abort', async () => {
    // 1. Early break cancels active sibling streams and closes candidate generator.
    let candidateClosed = false
    let siblingReads = 0
    const slowSibling = async function* (): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 50; i++) {
        siblingReads++
        await new Promise((r) => setTimeout(r, 5))
        yield new Uint8Array(32)
      }
    }
    const candidates = async function* (): AsyncGenerator<ImportCandidate> {
      try {
        await Promise.resolve()
        yield { path: 'd/first.bin', content: new Uint8Array([1]) }
        yield { path: 'd/second.bin', content: slowSibling() }
        yield { path: 'd/third.bin', content: slowSibling() }
      } finally {
        candidateClosed = true
      }
    }
    const store = { put: () => undefined }
    for await (const entry of importUnixfs(candidates(), store, {
      fileImportConcurrency: 3,
      chunkSize: 32,
    })) {
      if (entry.path === 'd/first.bin') break
    }
    const readsAtBreak = siblingReads
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(candidateClosed, true)
    assert.equal(siblingReads, readsAtBreak)

    // 2. Out-of-order failure: task #1 hangs on next() while task #2 fails immediately.
    let firstClosed = false
    const hungFirst: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<Uint8Array>>(() => {
              // Intentionally stays pending until cancelled.
            }),
          return() {
            firstClosed = true
            return Promise.resolve({ value: undefined, done: true as const })
          },
        }
      },
    }
    const failingSecond: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            await Promise.resolve()
            throw new Error('second failed fast')
          },
        }
      },
    }
    await assert.rejects(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'd/a.bin', content: hungFirst },
          { path: 'd/b.bin', content: failingSecond },
        ],
        store,
        { fileImportConcurrency: 2 }
      )) {
        // consume
      }
    }, /second failed fast/)
    assert.equal(firstClosed, true)

    // 3. Caller AbortSignal settles even while iterator.next() never resolves.
    const ac = new AbortController()
    let hungClosed = false
    const neverResolves: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<Uint8Array>>(() => {
              // Intentionally stays pending until aborted.
            }),
          return() {
            hungClosed = true
            return Promise.resolve({ value: undefined, done: true as const })
          },
        }
      },
    }
    setTimeout(() => ac.abort(new Error('timed out')), 10)
    await assert.rejects(
      () => importBytes(neverResolves, store, { signal: ac.signal }),
      /timed out/
    )
    assert.equal(hungClosed, true)
  })

  it('validates importer options, path segments, duplicate files, and custom leafImporter metadata', async () => {
    const store = { put: () => undefined }
    // maxChildrenPerNode < 2
    await assert.rejects(
      () => importBytes(new Uint8Array([1]), store, { maxChildrenPerNode: 1 }),
      RangeError
    )
    // shardFanoutBits outside [3, 10]
    await assert.rejects(
      () => importBytes(new Uint8Array([1]), store, { shardFanoutBits: 2 }),
      RangeError
    )
    await assert.rejects(
      () => importBytes(new Uint8Array([1]), store, { shardFanoutBits: 11 }),
      RangeError
    )
    // Unsafe path segments: .., NUL, unpaired surrogate
    for (const badPath of ['a/../b', 'a/b\0c', 'a/\uD800b']) {
      await assert.rejects(
        async () => {
          for await (const _ of importUnixfs(
            [{ path: badPath, content: new Uint8Array([1]) }],
            store
          )) {
            // consume
          }
        },
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-input'
      )
    }
    // Duplicate file paths throw path-conflict
    await assert.rejects(
      async () => {
        for await (const _ of importUnixfs(
          [
            { path: 'd/a.txt', content: new Uint8Array([1]) },
            { path: 'd/a.txt', content: new Uint8Array([2]) },
          ],
          store
        )) {
          // consume
        }
      },
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'path-conflict'
    )
    // Custom leafImporter omitting block on a non-empty single-leaf file with mtime
    const noBlockLeaf: LeafImporter = async function* () {
      const cid = await hashBlock(Uint8Array.of(9), RAW_CODEC)
      yield { cid, size: 1n }
    }
    await assert.rejects(
      () =>
        importFile(
          {
            path: 'm.bin',
            content: Uint8Array.of(9),
            mtime: { secs: 10n },
          },
          store,
          { leafImporter: noBlockLeaf }
        ),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-input'
    )
  })

  it('shards directories strictly at the exact serialized block byte threshold (including subdirectories)', async () => {
    const blocks = new Map<string, Uint8Array>()
    const store = {
      put(cid: Cid, bytes: Uint8Array) {
        blocks.set(cid.toString(), bytes)
      },
    }
    // 4 files + 4 populated subdirectories: flat block size includes the subdir links.
    const candidates: ImportCandidate[] = [
      { path: 'root/f1.txt', content: new Uint8Array([1]) },
      { path: 'root/f2.txt', content: new Uint8Array([2]) },
      { path: 'root/s1/a.txt', content: new Uint8Array([3]) },
      { path: 'root/s2/b.txt', content: new Uint8Array([4]) },
      { path: 'root/s3/c.txt', content: new Uint8Array([5]) },
      { path: 'root/s4/d.txt', content: new Uint8Array([6]) },
    ]
    // First import with huge threshold to get exact flat block length.
    let flatRoot: Cid | undefined
    for await (const entry of importUnixfs(candidates, store, {
      shardSplitThresholdBytes: 1_000_000,
    })) {
      flatRoot = entry.cid
    }
    assert.ok(flatRoot)
    const exactFlatBytes = (blocks.get(flatRoot.toString()) as Uint8Array)
      .length

    // Threshold === exactFlatBytes stays flat.
    blocks.clear()
    let atBoundary: Cid | undefined
    for await (const entry of importUnixfs(candidates, store, {
      shardSplitThresholdBytes: exactFlatBytes,
    })) {
      atBoundary = entry.cid
    }
    assert.ok(atBoundary)
    assert.equal(
      decodeUnixfs(
        decodeDagPb(blocks.get(atBoundary.toString()) as Uint8Array)
          .data as Uint8Array
      ).type,
      'directory'
    )

    // Threshold === exactFlatBytes - 1 shards into HAMT.
    blocks.clear()
    let overBoundary: Cid | undefined
    for await (const entry of importUnixfs(candidates, store, {
      shardSplitThresholdBytes: exactFlatBytes - 1,
    })) {
      overBoundary = entry.cid
    }
    assert.ok(overBoundary)
    assert.equal(
      decodeUnixfs(
        decodeDagPb(blocks.get(overBoundary.toString()) as Uint8Array)
          .data as Uint8Array
      ).type,
      'hamt-sharded-directory'
    )
  })

  it('encodes 3 GiB virtual file sizes accurately via custom leafImporter', async () => {
    const gib = 1n << 30n
    const leafImporter: LeafImporter = async function* () {
      for (let i = 0; i < 3; i++) {
        const cid = await hashBlock(Uint8Array.of(i), RAW_CODEC)
        yield { cid, size: gib }
      }
    }
    const blocks = new Map<string, Uint8Array>()
    const root = await importFile(
      { path: 'big.bin', content: Uint8Array.of(0) },
      {
        put(cid, bytes) {
          blocks.set(cid.toString(), bytes)
        },
      },
      { leafImporter }
    )
    const block = blocks.get(root.cid.toString())
    assert.ok(block)
    const data = '080218808080800c208080808004208080808004208080808004'
    const hex = block.toHex()
    assert.equal(hex.slice(-4 - data.length), `0a1a${data}`)
  })

  it('supports importDirectory for empty directories', async () => {
    const blocks = new Map<string, Uint8Array>()
    const dir = await importDirectory(
      { path: 'empty' },
      {
        put(cid, bytes) {
          blocks.set(cid.toString(), bytes)
        },
      }
    )
    assert.equal(dir.path, 'empty')
    assert.equal(blocks.size, 1)
    assert.equal(dir.unixfs?.type, 'directory')
  })

  it('closes pending candidate iterators and swallows sync return() throws on abort', async () => {
    const noopStore = { put: () => undefined }
    let candidateReturnCalls = 0
    const pendingCandidates: AsyncIterable<ImportCandidate> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise(() => undefined)
          },
          return() {
            candidateReturnCalls++
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }
    const ac1 = new AbortController()
    const run1 = (async () => {
      for await (const _ of importUnixfs(pendingCandidates, noopStore, {
        signal: ac1.signal,
      })) {
        // never reached
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 10))
    ac1.abort(new Error('stop candidates'))
    await assert.rejects(() => run1, /stop candidates/)
    assert.equal(candidateReturnCalls, 1)

    // Sync throw inside content iterator.return() must not escape abort()
    let returnCalled = false
    const throwingCloseContent: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise(() => undefined)
          },
          return() {
            returnCalled = true
            throw new Error('sync cleanup boom')
          },
        }
      },
    }
    const ac2 = new AbortController()
    const run2 = importBytes(throwingCloseContent, noopStore, {
      signal: ac2.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.doesNotThrow(() => ac2.abort(new Error('stop content')))
    await assert.rejects(() => run2, /stop content/)
    assert.equal(returnCalled, true)
  })

  it('rejects immediately when aborted during a pending directory block write', async () => {
    let releasePut: (() => void) | undefined
    const ac = new AbortController()
    const run = importDirectory(
      { path: 'deferred' },
      {
        put() {
          return new Promise<void>((resolve) => {
            releasePut = resolve
          })
        },
      },
      { signal: ac.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    ac.abort(new Error('cancel write'))
    await assert.rejects(() => run, /cancel write/)
    releasePut?.()
  })

  it('yields a completed file without blocking on a slow next candidate', async () => {
    const noopStore = { put: () => undefined }
    let releaseSecond: (() => void) | undefined
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    async function* lockstep(): AsyncGenerator<ImportCandidate> {
      yield { path: 'first.bin', content: Uint8Array.of(1, 2, 3) }
      await secondReady
      yield { path: 'second.bin', content: Uint8Array.of(4, 5, 6) }
    }

    const yielded: string[] = []
    for await (const entry of importUnixfs(lockstep(), noopStore)) {
      yielded.push(entry.path)
      if (entry.path === 'first.bin') {
        releaseSecond?.()
      }
    }
    assert.deepEqual(yielded, ['first.bin', 'second.bin'])
  })

  it('returns the requested entry from importFile and importDirectory for nested paths', async () => {
    const noopStore = { put: () => undefined }
    const file = await importFile(
      { path: 'dir/nested/file.txt', content: Uint8Array.of(42) },
      noopStore
    )
    assert.equal(file.path, 'dir/nested/file.txt')
    assert.equal(file.cid.code, RAW_CODEC)

    const wrappedFile = await importFile(
      { path: 'dir/nested/file.txt', content: Uint8Array.of(42) },
      noopStore,
      { wrapWithDirectory: true }
    )
    assert.equal(wrappedFile.path, '')
    assert.equal(wrappedFile.unixfs?.type, 'directory')

    const dir = await importDirectory(
      { path: 'outer/inner', mode: 0o700 },
      noopStore
    )
    assert.equal(dir.path, 'outer/inner')
    assert.equal(dir.unixfs?.mode, 0o700)

    const wrappedDir = await importDirectory(
      { path: 'outer/inner', mode: 0o700 },
      noopStore,
      { wrapWithDirectory: true }
    )
    assert.equal(wrappedDir.path, '')
    assert.equal(wrappedDir.unixfs?.type, 'directory')
  })

  it('rejects a custom leafImporter that yields zero leaves', async () => {
    const noopStore = { put: () => undefined }
    const emptyLeafImporter: LeafImporter = async function* () {
      // yields nothing
    }
    await assert.rejects(
      () =>
        importFile(
          { path: 'lost.bin', content: Uint8Array.of(1, 2), mode: 0o700 },
          noopStore,
          { leafImporter: emptyLeafImporter }
        ),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-input'
    )
  })

  it('matches upstream for empty wrapWithDirectory and threshold=0 empty directories', async () => {
    const noopStore = { put: () => undefined }
    const wrappedEmpty: string[] = []
    for await (const entry of importUnixfs([], noopStore, {
      wrapWithDirectory: true,
    })) {
      wrappedEmpty.push(`${entry.path}:${entry.cid.toString()}`)
    }
    const refWrappedEmpty: string[] = []
    for await (const entry of refImporter(
      [],
      { put: async () => undefined } as never,
      { profile: 'unixfs-v1-2025', wrapWithDirectory: true }
    )) {
      refWrappedEmpty.push(`${entry.path}:${entry.cid.toString()}`)
    }
    assert.deepEqual(wrappedEmpty, refWrappedEmpty)

    const flatZero = await importDirectory({ path: 'empty' }, noopStore, {
      shardSplitThresholdBytes: 0,
    })
    assert.equal(flatZero.unixfs?.type, 'directory')
  })

  it('flushes deeply nested directory trees iteratively without stack overflow', async () => {
    const noopStore = { put: () => undefined }
    const deepPath = Array.from({ length: 2500 }, () => 'd').join('/')
    let count = 0
    let lastPath = ''
    for await (const entry of importUnixfs({ path: deepPath }, noopStore)) {
      count++
      lastPath = entry.path
    }
    assert.equal(count, 2500)
    assert.equal(lastPath, 'd')
  })

  it('propagates read errors immediately without waiting on hanging or rejecting return()', async () => {
    const noopStore = { put: () => undefined }

    // Rejecting return() must not replace the original next() error
    const rejectingReturn: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return Promise.reject(new Error('original read error'))
          },
          return() {
            return Promise.reject(new Error('cleanup error'))
          },
        }
      },
    }
    await assert.rejects(
      () => importBytes(rejectingReturn, noopStore),
      /original read error/
    )

    // Hanging return() on a failing file must not stall aborting an active sibling
    let siblingClosed = false
    const hangingReturnFile: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return Promise.reject(new Error('file read failed'))
          },
          return() {
            return new Promise(() => undefined)
          },
        }
      },
    }
    const siblingFile: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise(() => undefined)
          },
          return() {
            siblingClosed = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }
    await assert.rejects(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'a.bin', content: siblingFile },
          { path: 'b.bin', content: hangingReturnFile },
        ],
        noopStore,
        { fileImportConcurrency: 2 }
      )) {
        // never reached
      }
    }, /file read failed/)
    assert.equal(siblingClosed, true)
  })

  it('cancels and unlocks a Web ReadableStream when aborted mid-read', async () => {
    let cancelReason: unknown
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // intentionally never enqueues
      },
      cancel(reason) {
        cancelReason = reason
      },
    })
    const ac = new AbortController()
    const run = importBytes(
      stream,
      { put: () => undefined },
      { signal: ac.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    const err = new Error('abort web stream')
    ac.abort(err)
    await assert.rejects(() => run, /abort web stream/)
    assert.equal(cancelReason, err)
    assert.equal(stream.locked, false)
  })

  it('avoids writing an unreachable raw block for single-chunk files with metadata', async () => {
    const singleBlocks = new Map<string, Uint8Array>()
    const single = await importFile(
      { path: 'meta.txt', content: Uint8Array.of(1, 2, 3), mode: 0o600 },
      {
        put(cid, bytes) {
          singleBlocks.set(cid.toString(), bytes)
        },
      }
    )
    assert.equal(singleBlocks.size, 1)
    assert.ok(singleBlocks.has(single.cid.toString()))

    // Multi-chunk file with metadata still persists both raw leaves and parent
    const multiBlocks = new Map<string, Uint8Array>()
    const multi = await importFile(
      { path: 'multi.txt', content: pattern(100), mode: 0o600 },
      {
        put(cid, bytes) {
          multiBlocks.set(cid.toString(), bytes)
        },
      },
      { chunkSize: 64 }
    )
    assert.equal(multiBlocks.size, 3)
    const pb = decodeDagPb(multiBlocks.get(multi.cid.toString()) as Uint8Array)
    assert.equal(pb.links.length, 2)
    for (const link of pb.links) {
      assert.ok(multiBlocks.has(link.hash.toString()))
    }
  })

  it('validates candidate mode and mtime eagerly before writing blocks', async () => {
    let writes = 0
    const store = {
      put() {
        writes++
      },
    }
    await assert.rejects(
      () =>
        importFile(
          {
            path: 'bad-mtime.bin',
            content: pattern(256),
            mtime: { secs: 0n, nsecs: 1_000_000_000 },
          },
          store,
          { chunkSize: 64 }
        ),
      RangeError
    )
    assert.equal(writes, 0)

    await assert.rejects(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'dir', mtime: { secs: 0n, nsecs: -1 } },
          { path: 'dir/file.bin', content: Uint8Array.of(1, 2, 3) },
        ],
        store
      )) {
        // never reached
      }
    }, RangeError)
    assert.equal(writes, 0)
  })

  it('rejects non-Uint8Array content chunks and accepts cross-realm Uint8Array and ReadableStream', async () => {
    const noopStore = { put: () => undefined }

    // Non-Uint8Array iterable chunks (ArrayBuffer, objects) must throw invalid-input
    await assert.rejects(
      () => importBytes([new ArrayBuffer(4)] as never, noopStore),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-input'
    )
    await assert.rejects(
      () => importBytes([Uint8Array.of(1, 2), { foo: 1 }] as never, noopStore),
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-input'
    )

    // Cross-realm Uint8Array (iframe in browser, node:vm in Node)
    let foreignBytes: Uint8Array
    let foreignStream: ReadableStream<Uint8Array> | undefined
    let foreignCancelReason: unknown
    let cleanupRealm: (() => void) | undefined

    if (typeof document === 'undefined') {
      const vmSpec = 'node:vm'
      const vm = (await import(vmSpec)) as typeof import('node:vm')
      foreignBytes = vm.runInNewContext(
        'new Uint8Array([104, 105, 33])'
      ) as Uint8Array
    } else {
      const iframe = document.createElement('iframe')
      document.body.appendChild(iframe)
      cleanupRealm = () => iframe.remove()
      const win = iframe.contentWindow as Window & typeof globalThis
      foreignBytes = new win.Uint8Array([104, 105, 33])
      foreignStream = new win.ReadableStream<Uint8Array>({
        pull() {
          // intentionally pending
        },
        cancel(reason) {
          foreignCancelReason = reason
        },
      })
    }

    try {
      assert.equal(foreignBytes instanceof Uint8Array, false)
      const localBlocks = new Map<string, Uint8Array>()
      const foreignBlocks = new Map<string, Uint8Array>()
      const localRes = await importBytes(Uint8Array.of(104, 105, 33), {
        put(cid, bytes) {
          localBlocks.set(cid.toString(), bytes)
        },
      })
      const foreignRes = await importBytes(foreignBytes, {
        put(cid, bytes) {
          foreignBlocks.set(cid.toString(), bytes)
        },
      })
      assert.equal(foreignRes.size, 3n)
      assert.equal(foreignRes.cid.toString(), localRes.cid.toString())
      assert.deepEqual(
        foreignBlocks.get(foreignRes.cid.toString()),
        localBlocks.get(localRes.cid.toString())
      )

      // Also verify cross-realm CID bytes work in encodeDagPb via toCidBytes
      const foreignCidBytes = new (
        foreignBytes.constructor as Uint8ArrayConstructor
      )(localRes.cid.bytes)
      assert.equal(foreignCidBytes instanceof Uint8Array, false)
      const { encodeDagPb } = await import('../src/dag-pb.ts')
      const encoded = encodeDagPb({
        links: [{ hash: foreignCidBytes, name: 'hi.txt', tsize: 3n }],
      })
      assert.equal(
        decodeDagPb(encoded).links[0]?.hash.toString(),
        localRes.cid.toString()
      )

      if (foreignStream !== undefined) {
        assert.equal(foreignStream instanceof ReadableStream, false)
        const ac = new AbortController()
        const run = importBytes(foreignStream, noopStore, { signal: ac.signal })
        await new Promise((resolve) => setTimeout(resolve, 10))
        const reason = new Error('abort iframe stream')
        ac.abort(reason)
        await assert.rejects(() => run, /abort iframe stream/)
        assert.equal(foreignCancelReason, reason)
        assert.equal(foreignStream.locked, false)
      }
    } finally {
      cleanupRealm?.()
    }
  })

  it('snapshots mutable candidates so reusing a candidate cannot drop deferred blocks', async () => {
    const blocks = new Map<string, Uint8Array>()
    let releaseFirst: (() => void) | undefined
    const firstReady = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const mutable: {
      path: string
      content: AsyncIterable<Uint8Array> | Uint8Array
      mode?: number
    } = {
      path: 'dir/a.txt',
      mode: 0o600,
      content: (async function* () {
        await firstReady
        yield Uint8Array.of(1, 2, 3)
      })(),
    }

    function* producer(): Generator<ImportCandidate> {
      yield mutable
      mutable.path = 'dir/b.txt'
      mutable.mode = undefined
      mutable.content = Uint8Array.of(4, 5, 6)
      releaseFirst?.()
      yield mutable
    }

    let rootCid: Cid | undefined
    for await (const entry of importUnixfs(producer(), {
      put(cid, bytes) {
        blocks.set(cid.toString(), bytes)
      },
    })) {
      rootCid = entry.cid
    }
    assert.ok(rootCid)
    const dirBlock = blocks.get(rootCid.toString())
    assert.ok(dirBlock)
    const dir = decodeDagPb(dirBlock)
    assert.equal(dir.links.length, 2)
    for (const link of dir.links) {
      assert.ok(
        blocks.has(link.hash.toString()),
        `missing block for ${link.name}`
      )
    }
  })

  it('aborts active siblings immediately on candidate validation failure and throwing return getter', async () => {
    const noopStore = { put: () => undefined }
    let siblingCancelled = false
    const pendingStream = new ReadableStream<Uint8Array>({
      pull() {
        // intentionally pending
      },
      cancel() {
        siblingCancelled = true
      },
    })
    let candidateReturnCalls = 0
    let step = 0
    const badCandidates: AsyncIterable<ImportCandidate> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            step++
            if (step === 1) {
              return Promise.resolve({
                value: { path: 'a.bin', content: pendingStream },
                done: false,
              })
            }
            return Promise.resolve({
              value: { path: 'b.bin', content: Uint8Array.of(1), mode: -1 },
              done: false,
            })
          },
          return() {
            candidateReturnCalls++
            return new Promise(() => undefined)
          },
        }
      },
    }

    await assert.rejects(async () => {
      for await (const _ of importUnixfs(badCandidates, noopStore)) {
        // never reached
      }
    }, RangeError)
    assert.equal(candidateReturnCalls, 1)
    assert.equal(siblingCancelled, true)
    assert.equal(pendingStream.locked, false)

    // Throwing `return` property getter must not mask the original `next()` error
    const throwingGetter: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return Promise.reject(new Error('root read failure'))
          },
          get return(): never {
            throw new Error('getter explosion')
          },
        }
      },
    }
    await assert.rejects(
      () => importBytes(throwingGetter, noopStore),
      /root read failure/
    )
  })

  it('cancels and unlocks a Web ReadableStream when a custom leafImporter stalls', async () => {
    let cancelReason: unknown
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) {
          controller.enqueue(Uint8Array.of(1, 2, 3, 4))
        }
      },
      cancel(reason) {
        cancelReason = reason
      },
    })

    const stalledLeafImporter: LeafImporter = async function* (chunks) {
      const iter = chunks[Symbol.asyncIterator]()
      const first = await iter.next()
      assert.equal(first.done, false)
      // Stall without exhausting or closing `chunks`
      await new Promise(() => undefined)
      yield { cid: await hashBlock(new Uint8Array(0), RAW_CODEC), size: 0n }
    }

    const ac = new AbortController()
    const run = importBytes(
      stream,
      { put: () => undefined },
      { chunkSize: 4, leafImporter: stalledLeafImporter, signal: ac.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    const err = new Error('abort stalled custom leafImporter')
    ac.abort(err)
    await assert.rejects(() => run, /abort stalled custom leafImporter/)
    assert.equal(cancelReason, err)
    assert.equal(stream.locked, false)
  })

  it('preserves intermediate dag-pb write errors while leaf stream is still open', async () => {
    const boom = new Error('dag-pb write boom')
    let sawDagPb = false
    const failingStore = {
      put(cid: Cid) {
        if (cid.code === DAG_PB_CODEC) {
          sawDagPb = true
          return Promise.reject(boom)
        }
        return undefined
      },
    }

    await assert.rejects(
      () =>
        importBytes(new Uint8Array(10), failingStore, {
          chunkSize: 2,
          maxChildrenPerNode: 4,
        }),
      (err) => err === boom
    )
    assert.equal(sawDagPb, true)

    // Same failure with an async ReadableStream that still has chunks pending:
    // the original error must propagate and cancel/unlock the stream.
    let cancelReason: unknown
    let chunksSent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent++
        if (chunksSent <= 4) {
          controller.enqueue(Uint8Array.of(chunksSent, chunksSent + 1))
        }
      },
      cancel(reason) {
        cancelReason = reason
      },
    })
    await assert.rejects(
      () =>
        importBytes(stream, failingStore, {
          chunkSize: 2,
          maxChildrenPerNode: 4,
          blockWriteConcurrency: 1,
        }),
      (err) => err === boom
    )
    assert.equal(cancelReason, boom)
    assert.equal(stream.locked, false)
  })

  it('preserves insertFile errors while later candidates remain in flight', async () => {
    let cancelReason: unknown
    const pendingStream = new ReadableStream<Uint8Array>({
      pull() {
        // never resolves
      },
      cancel(reason) {
        cancelReason = reason
      },
    })

    let thrown: unknown
    try {
      for await (const _ of importUnixfs(
        [
          { path: 'dup.txt', content: Uint8Array.of(1) },
          { path: 'dup.txt', content: Uint8Array.of(2) },
          { path: 'later.txt', content: pendingStream },
        ],
        { put: () => Promise.resolve() },
        { fileImportConcurrency: 4 }
      )) {
        // first entry yields before the duplicate path fails
      }
    } catch (error) {
      thrown = error
    }

    assert.ok(thrown instanceof UnixFSError)
    assert.equal(thrown.code, 'path-conflict')
    assert.match(thrown.message, /Duplicate/)
    assert.equal(cancelReason, thrown)
    assert.equal(pendingStream.locked, false)
  })

  it('imports candidates from a Web ReadableStream', async () => {
    const candidates: ImportCandidate[] = [
      { path: 'dir/a.txt', content: Uint8Array.of(1, 2, 3) },
      { path: 'dir/b.txt', content: Uint8Array.of(4, 5, 6) },
    ]
    const makeStream = () =>
      new ReadableStream<ImportCandidate>({
        start(controller) {
          for (const candidate of candidates) controller.enqueue(candidate)
          controller.close()
        },
      })

    const fromArray: string[] = []
    for await (const entry of importUnixfs(
      candidates,
      { put: () => undefined },
      { wrapWithDirectory: true }
    )) {
      fromArray.push(`${entry.path}:${entry.cid.toString()}`)
    }

    const fromStream: string[] = []
    for await (const entry of importUnixfs(
      makeStream(),
      { put: () => undefined },
      { wrapWithDirectory: true }
    )) {
      fromStream.push(`${entry.path}:${entry.cid.toString()}`)
    }
    assert.deepEqual(fromStream, fromArray)

    // Exercise the non-async-iterable ReadableStream path where
    // `Symbol.asyncIterator in source` and `Symbol.iterator in source` are false.
    const backing = makeStream()
    const streamWithoutAsyncIter = {
      [Symbol.toStringTag]: 'ReadableStream',
      getReader: () => backing.getReader(),
    } as unknown as ReadableStream<ImportCandidate>
    assert.equal(Symbol.asyncIterator in streamWithoutAsyncIter, false)
    assert.equal(Symbol.iterator in streamWithoutAsyncIter, false)

    const fromTagStream: string[] = []
    for await (const entry of importUnixfs(
      streamWithoutAsyncIter,
      { put: () => undefined },
      { wrapWithDirectory: true }
    )) {
      fromTagStream.push(`${entry.path}:${entry.cid.toString()}`)
    }
    assert.deepEqual(fromTagStream, fromArray)
  })
})
