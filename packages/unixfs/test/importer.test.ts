import {
  type ImportCandidate as RefCandidate,
  type ImporterOptions as RefOptions,
  importer as refImporter,
} from 'ipfs-unixfs-importer'
import { fixedSize } from 'ipfs-unixfs-importer/chunker'
import { balanced } from 'ipfs-unixfs-importer/layout'
import { assert, describe, expect, it } from 'vitest'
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
  assert.strictEqual(oursRoot.toString(), refRoot, 'root CID mismatch')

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
    assert.strictEqual(
      decodeUnixfs(flatRootPb.data as Uint8Array).type,
      'directory'
    )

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
    assert.strictEqual(shardRootUfs.type, 'hamt-sharded-directory')
    assert.strictEqual(shardRootUfs.fanout, 256n)
    assert.strictEqual(shardRootUfs.hashType, 0x22n)
    // Verify at least one sub-shard exists (collision split worked and matched!)
    const hasSubShard = shardRootPb.links.some(
      (l) => (l.name ?? '').length === 2
    )
    assert.strictEqual(hasSubShard, true)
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
    assert.strictEqual(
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
    assert.strictEqual(blocks.size, 3)

    const dirPb = decodeDagPb(blocks.get(root.toString()) as Uint8Array)
    assert.strictEqual(decodeUnixfs(dirPb.data as Uint8Array).mode, 0o750)
    assert.strictEqual(dirPb.links.length, 1)
    assert.strictEqual(dirPb.links[0]?.name, 'sub')

    const subPb = decodeDagPb(
      blocks.get(dirPb.links[0].hash.toString()) as Uint8Array
    )
    assert.strictEqual(decodeUnixfs(subPb.data as Uint8Array).mode, 0o700)
    assert.strictEqual(subPb.links[0]?.name, 'file.txt')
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
    assert.strictEqual(rootPb.links[0]?.name, 'file.txt')
  })

  it('rejects file/directory path conflicts explicitly', async () => {
    const store = { put: () => undefined }
    await expect(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'a', content: new Uint8Array([1]) },
          { path: 'a/b', content: new Uint8Array([2]) },
        ],
        store
      )) {
        // consume
      }
    }).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'path-conflict'
    )
  })

  it('aborts active sibling streams on out-of-order read, write, and path-conflict errors', async () => {
    const store = { put: () => undefined }

    // 1. Out-of-order failure: task #1 hangs on next() while task #2 fails immediately.
    let firstClosed = false
    const hungFirst: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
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
            throw new Error('disk read failed')
          },
        }
      },
    }
    await expect(async () => {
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
    }).rejects.toThrow(/disk read failed/)
    assert.strictEqual(firstClosed, true)

    // 2. Intermediate dag-pb write error propagates and cancels/unlocks an open ReadableStream.
    const boom = new Error('dag-pb write boom')
    let cancelReason: unknown
    let chunksSent = 0
    const openStream = new ReadableStream<Uint8Array>({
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
    await expect(() =>
      importBytes(
        openStream,
        {
          put(cid: Cid) {
            if (cid.code === DAG_PB_CODEC) return Promise.reject(boom)
            return undefined
          },
        },
        { chunkSize: 2, maxChildrenPerNode: 4, blockWriteConcurrency: 1 }
      )
    ).rejects.toSatisfy((err) => err === boom)
    assert.strictEqual(cancelReason, boom)
    assert.strictEqual(openStream.locked, false)

    // 3. Path-conflict error cancels and unlocks later in-flight sibling streams.
    let conflictCancelReason: unknown
    const pendingStream = new ReadableStream<Uint8Array>({
      pull() {
        // intentionally pending
      },
      cancel(reason) {
        conflictCancelReason = reason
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
    assert.strictEqual(thrown.code, 'path-conflict')
    assert.strictEqual(conflictCancelReason, thrown)
    assert.strictEqual(pendingStream.locked, false)
  })

  it('cancels active streams, pending iterators, and block writes on AbortSignal', async () => {
    const store = { put: () => undefined }

    // 1. Web ReadableStream aborted mid-read is cancelled with the abort reason and unlocked.
    let cancelReason: unknown
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // intentionally pending
      },
      cancel(reason) {
        cancelReason = reason
      },
    })
    const ac1 = new AbortController()
    const run1 = importBytes(stream, store, { signal: ac1.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const err1 = new Error('abort web stream')
    ac1.abort(err1)
    await expect(() => run1).rejects.toThrow(/abort web stream/)
    assert.strictEqual(cancelReason, err1)
    assert.strictEqual(stream.locked, false)

    // 2. Pending async iterator is closed when aborted.
    let iterClosed = false
    const neverResolves: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
          return() {
            iterClosed = true
            return Promise.resolve({ value: undefined, done: true as const })
          },
        }
      },
    }
    const ac2 = new AbortController()
    const run2 = importBytes(neverResolves, store, { signal: ac2.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    ac2.abort(new Error('timed out'))
    await expect(() => run2).rejects.toThrow(/timed out/)
    assert.strictEqual(iterClosed, true)

    // 3. Pending blockstore.put() rejects immediately on abort.
    let releasePut: (() => void) | undefined
    const ac3 = new AbortController()
    const run3 = importDirectory(
      { path: 'deferred' },
      {
        put() {
          return new Promise<void>((resolve) => {
            releasePut = resolve
          })
        },
      },
      { signal: ac3.signal }
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    ac3.abort(new Error('cancel write'))
    await expect(() => run3).rejects.toThrow(/cancel write/)
    releasePut?.()
  })

  it('cancels a pending read when an earlier abort listener stops propagation', async () => {
    const outer = new AbortController()
    outer.signal.addEventListener('abort', (event) => {
      event.stopImmediatePropagation()
    })
    const reading = Promise.withResolvers<void>()
    let cancelReason: unknown
    const stream = new ReadableStream<Uint8Array>(
      {
        /** Signal the first read without supplying any bytes. */
        pull() {
          reading.resolve()
        },
        /** Record the reason passed to the source by the reader. */
        cancel(reason) {
          cancelReason = reason
        },
      },
      { highWaterMark: 0 }
    )
    const store = { put: () => undefined }
    const pending = importBytes(stream, store, { signal: outer.signal })
    await reading.promise
    assert.strictEqual(stream.locked, true)
    const reason = new Error('stop import')
    outer.abort(reason)
    assert.strictEqual(cancelReason, reason)
    assert.strictEqual(stream.locked, false)
    await expect(pending).rejects.toBe(reason)
  })

  it('cancels sibling streams and closes candidate generators on early break', async () => {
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
    for await (const entry of importUnixfs(
      candidates(),
      { put: () => undefined },
      { fileImportConcurrency: 3, chunkSize: 32 }
    )) {
      if (entry.path === 'd/first.bin') break
    }
    const readsAtBreak = siblingReads
    await new Promise((r) => setTimeout(r, 30))
    assert.strictEqual(candidateClosed, true)
    assert.strictEqual(siblingReads, readsAtBreak)
  })

  it('accepts a reused iterable buffer and a Web stream that enqueues snapshots', async () => {
    /** Reuse one buffer when the consumer asks for the next chunk. */
    function* chunks() {
      const scratch = Uint8Array.of(1)
      yield scratch
      scratch[0] = 2
      yield scratch
    }

    const stream = new ReadableStream<Uint8Array>({
      /** Queue both chunks before the importer can read either one. */
      start(controller) {
        for (const chunk of chunks()) controller.enqueue(new Uint8Array(chunk))
        controller.close()
      },
    })
    for (const content of [chunks(), stream]) {
      const blocks: Uint8Array[] = []
      await importBytes(content, {
        /** Collect the raw leaf for comparison. */
        put(_cid, bytes) {
          blocks.push(bytes)
        },
      })
      assert.deepEqual(blocks, [Uint8Array.of(1, 2)])
    }
  })

  it('copies async iterable chunks (including reused Node Buffers) so stored leaves always match their CIDs', async () => {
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
        assert.strictEqual(rehashed.toString(), key)
      }
    }
    const fromBuf = await importBytes(expected, store, { chunkSize: 64 })
    assert.strictEqual(fromStream.cid.toString(), fromBuf.cid.toString())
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
    assert.strictEqual(smallBytes.length, 5)
    assert.strictEqual(smallBytes.buffer.byteLength, 5)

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

  it('validates importer options, path segments, mode, chunks, and duplicate files', async () => {
    const store = { put: () => undefined }
    // maxChildrenPerNode < 2
    await expect(() =>
      importBytes(new Uint8Array([1]), store, { maxChildrenPerNode: 1 })
    ).rejects.toThrow(RangeError)
    // shardFanoutBits outside [3, 10]
    await expect(() =>
      importBytes(new Uint8Array([1]), store, { shardFanoutBits: 2 })
    ).rejects.toThrow(RangeError)
    await expect(() =>
      importBytes(new Uint8Array([1]), store, { shardFanoutBits: 11 })
    ).rejects.toThrow(RangeError)
    // Invalid mode
    await expect(() =>
      importFile(
        { path: 'bad-mode.bin', content: Uint8Array.of(1), mode: -1 },
        store
      )
    ).rejects.toThrow(RangeError)
    // Unsafe path segments: .., NUL, unpaired surrogate
    for (const badPath of ['a/../b', 'a/b\0c', 'a/\uD800b']) {
      await expect(async () => {
        for await (const _ of importUnixfs(
          [{ path: badPath, content: new Uint8Array([1]) }],
          store
        )) {
          // consume
        }
      }).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-input'
      )
    }
    // Non-Uint8Array content chunks
    await expect(() =>
      importBytes([new ArrayBuffer(4)] as never, store)
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-input'
    )
    // Duplicate file paths throw path-conflict
    await expect(async () => {
      for await (const _ of importUnixfs(
        [
          { path: 'd/a.txt', content: new Uint8Array([1]) },
          { path: 'd/a.txt', content: new Uint8Array([2]) },
        ],
        store
      )) {
        // consume
      }
    }).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'path-conflict'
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
    assert.strictEqual(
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
    assert.strictEqual(
      decodeUnixfs(
        decodeDagPb(blocks.get(overBoundary.toString()) as Uint8Array)
          .data as Uint8Array
      ).type,
      'hamt-sharded-directory'
    )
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
    assert.strictEqual(dir.path, 'empty')
    assert.strictEqual(blocks.size, 1)
    assert.strictEqual(dir.unixfs?.type, 'directory')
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
    assert.strictEqual(file.path, 'dir/nested/file.txt')
    assert.strictEqual(file.cid.code, RAW_CODEC)

    const wrappedFile = await importFile(
      { path: 'dir/nested/file.txt', content: Uint8Array.of(42) },
      noopStore,
      { wrapWithDirectory: true }
    )
    assert.strictEqual(wrappedFile.path, '')
    assert.strictEqual(wrappedFile.unixfs?.type, 'directory')

    const dir = await importDirectory(
      { path: 'outer/inner', mode: 0o700 },
      noopStore
    )
    assert.strictEqual(dir.path, 'outer/inner')
    assert.strictEqual(dir.unixfs?.mode, 0o700)

    const wrappedDir = await importDirectory(
      { path: 'outer/inner', mode: 0o700 },
      noopStore,
      { wrapWithDirectory: true }
    )
    assert.strictEqual(wrappedDir.path, '')
    assert.strictEqual(wrappedDir.unixfs?.type, 'directory')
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
    assert.strictEqual(flatZero.unixfs?.type, 'directory')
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
    assert.strictEqual(singleBlocks.size, 1)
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
    assert.strictEqual(multiBlocks.size, 3)
    const pb = decodeDagPb(multiBlocks.get(multi.cid.toString()) as Uint8Array)
    assert.strictEqual(pb.links.length, 2)
    for (const link of pb.links) {
      assert.ok(multiBlocks.has(link.hash.toString()))
    }
  })

  it('imports candidates from a Web ReadableStream', async () => {
    const candidates: ImportCandidate[] = [
      { path: 'dir/a.txt', content: Uint8Array.of(1, 2, 3) },
      { path: 'dir/b.txt', content: Uint8Array.of(4, 5, 6) },
    ]
    const stream = new ReadableStream<ImportCandidate>({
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
      stream,
      { put: () => undefined },
      { wrapWithDirectory: true }
    )) {
      fromStream.push(`${entry.path}:${entry.cid.toString()}`)
    }
    assert.deepEqual(fromStream, fromArray)
  })
})
