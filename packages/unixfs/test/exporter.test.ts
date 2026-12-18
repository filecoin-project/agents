import { assert, describe, expect, it, vi } from 'vitest'
import { type Cid, DAG_PB_CODEC, hashBlock, RAW_CODEC } from '../src/cid.ts'
import { encodeDagPb } from '../src/dag-pb.ts'
import { UnixFSError } from '../src/errors.ts'
import {
  decodeUnixfsNode,
  type ListDirectoryBudget,
  listDirectory,
  lookupDirectory,
  type ReadableBlockstore,
  readUnixfsFile,
  resolveUnixfs,
} from '../src/exporter.ts'
import { importBytes, importUnixfs } from '../src/importer.ts'
import { encodeUnixfs } from '../src/unixfs.ts'

function memoryBlockstore(): {
  blocks: Map<string, Uint8Array>
  put(cid: Cid, bytes: Uint8Array): void
  get(cid: Cid): Uint8Array
} {
  const blocks = new Map<string, Uint8Array>()
  return {
    blocks,
    put(cid, bytes) {
      blocks.set(cid.toString(), bytes)
    },
    get(cid) {
      const bytes = blocks.get(cid.toString())
      if (bytes == null) throw new Error(`missing block ${cid.toString()}`)
      return bytes
    },
  }
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of stream) {
    chunks.push(chunk)
    total += chunk.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

describe('UnixFS exporter', () => {
  it('round-trips multi-chunk files with full and ranged reads and read-ahead hints', async () => {
    const store = memoryBlockstore()
    const payload = new Uint8Array(5000)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff

    const root = await importBytes(payload, store, {
      chunkSize: 1024,
      maxChildrenPerNode: 3,
    })

    const node = decodeUnixfsNode(root.cid, store.get(root.cid))
    assert.ok(node.kind === 'file')
    assert.strictEqual(node.size, payload.length)

    // Full read
    assert.deepEqual(await collect(readUnixfsFile(store, node)), payload)

    // Mid-chunk slice spanning multiple leaves and levels
    const start = 900
    const end = 3400
    const hints: number[] = []
    const fetchedOffsets: number[] = []
    const slice = await collect(
      readUnixfsFile(store, node, {
        start,
        end,
        readAhead: 2,
        beforeChild(child, upcoming) {
          fetchedOffsets.push(child.offset)
          hints.push(upcoming.length)
        },
      })
    )
    assert.deepEqual(slice, payload.subarray(start, end))
    assert.ok(fetchedOffsets.length > 0)
    assert.ok(hints.every((n) => n <= 2))

    // Empty range yields nothing and fetches nothing
    let touched = false
    const empty = await collect(
      readUnixfsFile(
        {
          get() {
            touched = true
            return new Uint8Array(0)
          },
        },
        node,
        { start: 10, end: 10 }
      )
    )
    assert.strictEqual(empty.length, 0)
    assert.strictEqual(touched, false)
  })

  it('resolves paths and lists entries across flat and HAMT-sharded directories', async () => {
    const store = memoryBlockstore()
    const files = Array.from({ length: 120 }, (_, i) => ({
      path: `dir/file-${String(i).padStart(3, '0')}.txt`,
      content: new TextEncoder().encode(`content-${i}`),
    }))
    let rootCid: Cid | undefined
    for await (const entry of importUnixfs(files, store, {
      shardSplitThresholdBytes: 512,
      wrapWithDirectory: true,
    })) {
      rootCid = entry.cid
    }
    assert.ok(rootCid)

    const dir = await resolveUnixfs(store, rootCid, ['dir'])
    assert.ok(dir.kind === 'directory')
    assert.strictEqual(dir.fanout, 256)

    // Direct HAMT lookup
    const targetCid = await lookupDirectory(store, dir, 'file-077.txt')
    assert.ok(targetCid)
    const targetNode = decodeUnixfsNode(targetCid, store.get(targetCid))
    assert.ok(targetNode.kind === 'file')
    assert.strictEqual(
      new TextDecoder().decode(
        await collect(readUnixfsFile(store, targetNode))
      ),
      'content-77'
    )
    assert.strictEqual(
      await lookupDirectory(store, dir, 'missing.txt'),
      undefined
    )

    // Full sorted listing
    const all = await listDirectory(store, dir)
    assert.strictEqual(all.length, 120)
    assert.strictEqual(all[0]?.name, 'file-000.txt')
    assert.strictEqual(all[119]?.name, 'file-119.txt')

    // Entry budget truncates cleanly
    const budget: ListDirectoryBudget = {
      entries: 10,
      shards: 100,
      truncated: false,
    }
    const partial = await listDirectory(store, dir, { budget })
    assert.strictEqual(partial.length, 10)
    assert.strictEqual(budget.truncated, true)

    // Missing path segment and traversing through a file reject with not-found
    await expect(() =>
      resolveUnixfs(store, rootCid, ['dir', 'nope'])
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof UnixFSError && err.code === 'not-found'
    )
    await expect(() =>
      resolveUnixfs(store, rootCid, ['dir', 'file-000.txt', 'child'])
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof UnixFSError && err.code === 'not-found'
    )
  })

  it('calls beforeBlock only for path nodes when lookup reads a HAMT sub-shard', async () => {
    const store = memoryBlockstore()
    // Both names occupy slot 0 at fanout 8, then split in the next shard.
    const files = [
      { path: 'file2', content: Uint8Array.of(2) },
      { path: 'file12', content: Uint8Array.of(12) },
    ]
    let root: Cid | undefined
    for await (const entry of importUnixfs(files, store, {
      wrapWithDirectory: true,
      shardSplitThresholdBytes: 0,
      shardFanoutBits: 3,
    })) {
      root = entry.cid
    }
    assert.ok(root)

    const get = vi.spyOn(store, 'get')
    const beforeBlock = vi.fn()
    const file = await resolveUnixfs(store, root, ['file2'], { beforeBlock })
    expect(get).toHaveBeenCalledTimes(3)
    assert.deepEqual(beforeBlock.mock.calls, [
      [root, ['file2']],
      [file.cid, []],
    ])
  })

  it('rejects invalid UnixFS nodes, bad HAMT parameters, and unsafe directory names', async () => {
    const rawBytes = new Uint8Array([1, 2, 3])
    const rawCid = await hashBlock(rawBytes, RAW_CODEC)
    const pbCid = await hashBlock(rawBytes, DAG_PB_CODEC)

    // Raw block decodes as a single-block file
    const rawNode = decodeUnixfsNode(rawCid, rawBytes)
    assert.ok(rawNode.kind === 'file')
    assert.strictEqual(rawNode.size, 3)

    // Non-raw, non-dag-pb codecs (such as dag-cbor 0x71) are rejected as unsupported
    const cborCid = await hashBlock(rawBytes, 0x71)
    expect(() => decodeUnixfsNode(cborCid, rawBytes)).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'unsupported'
      )
    )

    // Non-UnixFS dag-pb
    expect(() => decodeUnixfsNode(pbCid, encodeDagPb({ links: [] }))).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-dag-pb'
      )
    )

    // Symlink decodes as a symlink node
    const symlinkTarget = new TextEncoder().encode('/etc/passwd')
    const symlinkNode = decodeUnixfsNode(
      pbCid,
      encodeDagPb({
        data: encodeUnixfs({
          type: 'symlink',
          data: symlinkTarget,
        }),
        links: [],
      })
    )
    assert.ok(symlinkNode.kind === 'symlink')
    assert.deepEqual(symlinkNode.target, symlinkTarget)

    // Metadata UnixFS nodes are unsupported
    expect(() =>
      decodeUnixfsNode(
        pbCid,
        encodeDagPb({
          data: encodeUnixfs({ type: 'metadata' }),
          links: [],
        })
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'unsupported'
      )
    )

    // Bad HAMT fanout and hashType
    for (const fanout of [1n, 3n, 2048n]) {
      const shard = encodeDagPb({
        data: encodeUnixfs({
          type: 'hamt-sharded-directory',
          data: new Uint8Array([0]),
          fanout,
        }),
        links: [],
      })
      expect(() => decodeUnixfsNode(pbCid, shard)).toThrow(
        expect.toSatisfy(
          (err: unknown) =>
            err instanceof UnixFSError && err.code === 'invalid-hamt'
        )
      )
    }
    expect(() =>
      decodeUnixfsNode(
        pbCid,
        encodeDagPb({
          data: encodeUnixfs({
            type: 'hamt-sharded-directory',
            data: new Uint8Array([0]),
            fanout: 256n,
            hashType: 0x12n,
          }),
          links: [],
        })
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-hamt'
      )
    )

    // Mismatched fileSize vs blockSizes
    const forgedData = encodeUnixfs({ type: 'file', blockSizes: [5n] })
    const at = forgedData.findIndex(
      (b, idx) => b === 0x18 && forgedData[idx + 1] === 5
    )
    const forged = new Uint8Array(forgedData)
    forged[at + 1] = 9
    expect(() =>
      decodeUnixfsNode(
        pbCid,
        encodeDagPb({ data: forged, links: [{ hash: rawCid, tsize: 5 }] })
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) =>
          err instanceof UnixFSError && err.code === 'invalid-unixfs'
      )
    )

    // File size past MAX_SAFE_INTEGER
    expect(() =>
      decodeUnixfsNode(
        pbCid,
        encodeDagPb({
          data: encodeUnixfs({ type: 'file', blockSizes: [1n << 60n] }),
          links: [{ hash: rawCid, tsize: 1 }],
        })
      )
    ).toThrow(
      expect.toSatisfy(
        (err: unknown) => err instanceof UnixFSError && err.code === 'overflow'
      )
    )

    // Unsafe directory entry names are skipped
    const dirtyDir = decodeUnixfsNode(
      pbCid,
      encodeDagPb({
        data: encodeUnixfs({ type: 'directory' }),
        links: ['', '.', '..', 'a/b', 'safe.txt'].map((name) => ({
          name,
          hash: rawCid,
          tsize: 3,
        })),
      })
    )
    assert.ok(dirtyDir.kind === 'directory')
    const listed = await listDirectory(
      {
        get() {
          throw new Error('should not fetch')
        },
      } satisfies ReadableBlockstore,
      dirtyDir
    )
    assert.deepEqual(
      listed.map((e) => e.name),
      ['safe.txt']
    )

    // Child block whose decoded size differs from parent blockSizes fails readUnixfsFile
    const badParent = decodeUnixfsNode(
      pbCid,
      encodeDagPb({
        data: encodeUnixfs({ type: 'file', blockSizes: [10n] }),
        links: [{ hash: rawCid, tsize: 10 }],
      })
    )
    assert.ok(badParent.kind === 'file')
    await expect(() =>
      collect(readUnixfsFile({ get: () => rawBytes }, badParent))
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnixFSError && err.code === 'invalid-unixfs'
    )
  })

  it('skips zero-length child links during file reads', async () => {
    const a = Uint8Array.of(0x41)
    const b = Uint8Array.of(0x42)
    const empty = new Uint8Array(0)
    const cidA = await hashBlock(a, RAW_CODEC)
    const cidEmpty = await hashBlock(empty, RAW_CODEC)
    const cidB = await hashBlock(b, RAW_CODEC)
    const rootBytes = encodeDagPb({
      data: encodeUnixfs({ type: 'file', blockSizes: [1n, 0n, 1n] }),
      links: [
        { hash: cidA, tsize: 1 },
        { hash: cidEmpty, tsize: 0 },
        { hash: cidB, tsize: 1 },
      ],
    })
    const rootCid = await hashBlock(rootBytes, DAG_PB_CODEC)
    const node = decodeUnixfsNode(rootCid, rootBytes)
    assert.ok(node.kind === 'file')

    const map = new Map<string, Uint8Array>([
      [cidA.toString(), a],
      [cidB.toString(), b],
    ])
    const out = await collect(
      readUnixfsFile(
        {
          get(cid) {
            const found = map.get(cid.toString())
            if (found == null) throw new Error(`missing ${cid.toString()}`)
            return found
          },
        },
        node
      )
    )
    assert.deepEqual(out, Uint8Array.of(0x41, 0x42))
  })
})
