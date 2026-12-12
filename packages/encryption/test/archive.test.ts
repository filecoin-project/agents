import { encodeCarHeader } from '@filecoin-project/car/header'
import { KeysmithError } from '@filoz/keysmith'
import type {
  KeyResolver,
  RandomAccessSource,
} from 'filecoin-encryption-envelope'
import * as fee from 'filecoin-encryption-envelope'
import { assert, describe, expect, test } from 'vitest'
import { type Archive, openArchive } from '../src/archive.ts'
import { emitInnerCar } from '../src/car/index.ts'
import {
  CAR_CONTENT_TYPE,
  CHUNK_SIZE,
  encrypt,
  ownerKeyResolver,
  readEnvelopeHeader,
} from '../src/envelope.ts'
import { DecryptError } from '../src/errors.ts'
import { OWNER, STRANGER } from './fixtures/keys.ts'
import {
  collect,
  concat,
  fixture,
  type MemoryTree,
  memoryInput,
  randomBytes,
  sameBytes,
  seal as sealTree,
  text,
} from './helpers.ts'

/** A plaintext name that must never reach an error message. */
const SECRET = 'payroll-2026-secret'
const BIG = new Uint8Array(randomBytes(CHUNK_SIZE * 40 + 1234))
const TREE = {
  [SECRET]: null,
  [`${SECRET}/a.txt`]: 'alpha',
  [`${SECRET}/big.bin`]: BIG,
  [`${SECRET}/empty`]: null,
  [`${SECRET}/zero.txt`]: '',
}

/** Pack and encrypt `tree` with the owner wallet. */
const seal = (tree: MemoryTree) => sealTree(tree, { owner: OWNER })

/** A range source over `bytes` that counts what it serves, and can cut every range short. */
function rangeSource(bytes: Uint8Array, cut = 0) {
  const counter = { served: 0 }
  const source: RandomAccessSource = {
    size: bytes.length,
    openRange(offset, length) {
      const end = Math.max(offset, offset + length - cut)
      counter.served += end - offset
      return Promise.resolve(new Blob([bytes.slice(offset, end)]).stream())
    },
  }
  return { source, counter }
}

/** A resolver that remembers the key it handed out. */
function watched(resolver: KeyResolver) {
  const seen: { key?: Uint8Array } = {}
  const resolve: KeyResolver = async (info, signal) => {
    seen.key = await resolver(info, signal)
    return seen.key
  }
  return { resolve, seen }
}

/** Assert an archive call fails with `code`, naming nothing from inside. */
async function fails(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => {
    assert.ok(error instanceof DecryptError, String(error))
    assert.strictEqual(error.code, code)
    assert.ok(!error.message.includes(SECRET), error.message)
    return true
  })
}

const readAll = (archive: Archive, path: string) => collect(archive.open(path))

describe('openArchive', () => {
  test("a resolver's format 1 refusal is format-1, as decrypt reports it", async () => {
    const { bytes } = await seal(TREE)
    await fails(
      openArchive(bytes, () =>
        Promise.reject(
          new KeysmithError(
            'format-1',
            'keysmith 0.1.0 (format 1) data is not supported: a piece with foc/ks labels'
          )
        )
      ),
      'format-1'
    )
  })

  test('lists the tree and reads each file', async () => {
    const { bytes } = await seal(TREE)
    const archive = await openArchive(bytes, ownerKeyResolver(OWNER))
    assert.strictEqual(archive.name, SECRET)
    assert.strictEqual(archive.kind, 'directory')
    assert.deepEqual(
      archive.list().map((e) => [e.path, e.directory, e.size]),
      [
        [SECRET, true, 0],
        [`${SECRET}/a.txt`, false, 5],
        [`${SECRET}/big.bin`, false, BIG.length],
        [`${SECRET}/empty`, true, 0],
        [`${SECRET}/zero.txt`, false, 0],
      ]
    )
    assert.strictEqual(text(await readAll(archive, `${SECRET}/a.txt`)), 'alpha')
    assert.ok(sameBytes(await readAll(archive, `${SECRET}/big.bin`), BIG))
    assert.strictEqual((await readAll(archive, `${SECRET}/zero.txt`)).length, 0)
    archive.close()
  })

  test('reads a byte range of one file, and decrypts only the leaves it overlaps', async () => {
    const { bytes } = await seal(TREE)
    const { source, counter } = rangeSource(bytes)
    const archive = await openArchive(source, ownerKeyResolver(OWNER))
    const path = `${SECRET}/big.bin`
    const before = counter.served
    const read = (offset?: number, length?: number) =>
      collect(archive.open(path, { offset, length }))
    // Inside one leaf, across a leaf edge, and to the end of the file.
    for (const [offset, length] of [
      [5, 100],
      [1024 * 1024 - 7, 4000],
      [BIG.length - 10, 500],
    ] as const) {
      assert.ok(
        sameBytes(
          await read(offset, length),
          BIG.subarray(offset, offset + length)
        ),
        `${offset}+${length}`
      )
    }
    // An empty range inside the file reads nothing from the source.
    const idle = counter.served
    assert.strictEqual((await read(1, 0)).length, 0)
    assert.strictEqual(counter.served, idle)
    assert.ok(
      counter.served - before < BIG.length / 2,
      `served ${counter.served - before} of ${BIG.length}`
    )
    assert.ok(sameBytes(await read(3_000_000), BIG.subarray(3_000_000)))
    assert.ok(sameBytes(await read(undefined, 9), BIG.subarray(0, 9)))
    assert.strictEqual((await read(BIG.length + 5, 10)).length, 0)
    assert.strictEqual((await read(100, 0)).length, 0)
    assert.strictEqual(
      text(await collect(archive.open(`${SECRET}/a.txt`, { offset: 2 }))),
      'pha'
    )
    expect(() => archive.open(path, { offset: -1 })).toThrow(RangeError)
    expect(() => archive.open(path, { length: 1.5 })).toThrow(RangeError)
    archive.close()
  })

  test('lists a folder of empty folders, which has no leaf', async () => {
    const { bytes, plan } = await seal({ d: null, 'd/e': null })
    assert.strictEqual(plan.layout.leaves.length, 0)
    const archive = await openArchive(bytes, ownerKeyResolver(OWNER))
    assert.deepEqual(
      archive.list().map((e) => [e.path, e.directory]),
      [
        ['d', true],
        ['d/e', true],
      ]
    )
    archive.close()
  })

  test('reads one small file without decrypting the rest', async () => {
    const { bytes } = await seal(TREE)
    const { source, counter } = rangeSource(bytes)
    const archive = await openArchive(source, ownerKeyResolver(OWNER))
    await readAll(archive, `${SECRET}/a.txt`)
    assert.ok(
      counter.served < bytes.length / 4,
      `served ${counter.served} of ${bytes.length}`
    )
    archive.close()
  })

  test('reads a single file and filecoin-pin golden envelope', async () => {
    const single = await seal({ 'one.txt': 'just one' })
    const one = await openArchive(single.bytes, ownerKeyResolver(OWNER))
    assert.strictEqual(one.kind, 'file')
    assert.strictEqual(text(await readAll(one, 'one.txt')), 'just one')
    one.close()

    const golden = await fixture('report.fee')
    const report = await openArchive(golden, ownerKeyResolver(OWNER))
    assert.strictEqual(
      text(await readAll(report, 'report/hello.txt')),
      'hello, filecoin\n'
    )
    assert.strictEqual(
      text(await readAll(report, 'report/notes/a.md')),
      '# a\n'
    )
    report.close()
  })

  test('zeroes the key on close, and refuses reads after it', async () => {
    const { bytes } = await seal(TREE)
    const { resolve, seen } = watched(ownerKeyResolver(OWNER))
    const archive = await openArchive(bytes, resolve)
    archive.close()
    assert.ok(seen.key?.every((b) => b === 0))
    expect(() => archive.open(`${SECRET}/a.txt`)).toThrow(
      expect.objectContaining({
        code: 'archive-closed',
      })
    )
  })

  test('zeroes the key when opening fails, and names nothing from inside', async () => {
    const { bytes } = await seal(TREE)
    const tampered = bytes.slice()
    tampered[tampered.length - 100] ^= 1
    // The last chunk holds leaves only, so the prefix still opens; a read of the big file fails.
    const archive = await openArchive(tampered, ownerKeyResolver(OWNER))
    await fails(readAll(archive, `${SECRET}/big.bin`), 'wrong-key-or-modified')
    archive.close()

    // A byte of the first chunk, which holds the dag-pb prefix.
    const header = await readEnvelopeHeader(bytes)
    const early = bytes.slice()
    early[(header?.headerLength ?? 0) + 10] ^= 1
    const { resolve, seen } = watched(ownerKeyResolver(OWNER))
    await fails(openArchive(early, resolve), 'wrong-key-or-modified')
    assert.ok(seen.key?.every((b) => b === 0))
  })

  test('another wallet gets the key error, and a short range is worth retrying', async () => {
    const { bytes } = await seal(TREE)
    await fails(openArchive(bytes, ownerKeyResolver(STRANGER)), 'not-owner')
    const { source } = rangeSource(bytes, 1)
    await fails(
      openArchive(source, ownerKeyResolver(OWNER)),
      'incomplete-download'
    )
  })

  test('an envelope of another length than its header says is modified, not worth retrying', async () => {
    const { bytes } = await seal(TREE)
    const padded = new Uint8Array(bytes.length + 1)
    padded.set(bytes)
    await fails(
      openArchive(padded, ownerKeyResolver(OWNER)),
      'wrong-key-or-modified'
    )
    await fails(
      openArchive(bytes.subarray(0, bytes.length - 1), ownerKeyResolver(OWNER)),
      'wrong-key-or-modified'
    )
  })

  test('refuses an inner CAR that is not metadata-first', async () => {
    const { plan } = await seal({ d: null, 'd/a': 'alpha' })
    const { source } = memoryInput({ d: null, 'd/a': 'alpha' })
    const inner = await collect(emitInnerCar(plan, source))
    // The same blocks with the leaf first.
    const leaf = plan.layout.leaves[0]
    const node = plan.layout.metadata
    assert.ok(leaf != null)
    const leafSection = inner.slice(leaf.offset, leaf.dataOffset + leaf.len)
    const nodes = inner.slice(
      node[0]?.offset ?? 0,
      (node.at(-1)?.offset ?? 0) + (node.at(-1)?.len ?? 0)
    )
    const header = encodeCarHeader([plan.root])
    const reordered = concat([header, leafSection, nodes])
    assert.strictEqual(reordered.length, inner.length)
    const { envelope } = await encrypt([reordered], {
      contentLength: reordered.length,
      credentials: { owner: OWNER },
      dataSets: [],
    })
    await fails(
      openArchive(await collect(envelope), ownerKeyResolver(OWNER)),
      'not-metadata-first'
    )
  })

  test('charges only metadata to the budget, and all of it', async () => {
    // A file of 72 KiB has a small prefix: its leaf doesn't count against 4 KiB.
    const file = await seal({
      'one.bin': new Uint8Array(randomBytes(72 * 1024)),
    })
    const one = await openArchive(file.bytes, ownerKeyResolver(OWNER), {
      maxMetadataBytes: 4096,
    })
    assert.strictEqual((await readAll(one, 'one.bin')).length, 72 * 1024)
    one.close()
    // A folder whose sections each fit in 256 bytes but together don't.
    const { bytes, plan } = await seal(TREE)
    const prefix = plan.layout.metadata.at(-1)
    assert.ok(prefix != null && prefix.offset + prefix.len > 256)
    await fails(
      openArchive(bytes, ownerKeyResolver(OWNER), { maxMetadataBytes: 256 }),
      'layout-limit'
    )
  })

  test('refuses a tree past its limits', async () => {
    const { bytes } = await seal(TREE)
    await fails(
      openArchive(bytes, ownerKeyResolver(OWNER), { maxEntries: 2 }),
      'layout-limit'
    )
    await fails(
      openArchive(bytes, ownerKeyResolver(OWNER), { maxMetadataBytes: 64 }),
      'layout-limit'
    )
  })

  /**
   * Controllable range source: once `gating`, holds each range request behind a
   * deterministic promise gate and resolves `onCancel` when its stream is cancelled.
   */
  function controllableSource(bytes: Uint8Array) {
    interface Gate {
      release: () => void
      cancelled: boolean
      onCancel: Promise<void>
    }
    const gates: Gate[] = []
    const waiters: Array<() => void> = []
    const control = { gating: false }
    const waitForGates = (count: number): Promise<void> =>
      gates.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = (): void => {
              if (gates.length >= count) resolve()
              else waiters.push(check)
            }
            waiters.push(check)
          })
    const source: RandomAccessSource = {
      size: bytes.length,
      async openRange(offset, length) {
        const part = bytes.slice(offset, offset + length)
        if (!control.gating) return new Blob([part]).stream()
        let release = (): void => undefined
        let notifyCancel = (): void => undefined
        const onCancel = new Promise<void>((resolve) => {
          notifyCancel = resolve
        })
        const ready = new Promise<void>((resolve) => {
          release = resolve
        })
        const gate: Gate = { release, cancelled: false, onCancel }
        gates.push(gate)
        for (const notify of waiters.splice(0)) notify()
        await ready
        let sent = false
        return new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (sent) return controller.close()
              sent = true
              controller.enqueue(part)
            },
            cancel() {
              gate.cancelled = true
              notifyCancel()
            },
          },
          { highWaterMark: 0 }
        )
      },
    }
    return { source, gates, control, waitForGates }
  }

  test('close() during a read cancels the range read and refuses subsequent reads', async () => {
    const { bytes } = await seal(TREE)
    const { source, gates, control, waitForGates } = controllableSource(bytes)
    const archive = await openArchive(source, ownerKeyResolver(OWNER))
    control.gating = true
    const reading = readAll(archive, `${SECRET}/big.bin`)
    await waitForGates(1)
    archive.close()
    gates[0]?.release()
    await fails(reading, 'archive-closed')
    await gates[0]?.onCancel
    assert.strictEqual(gates[0]?.cancelled, true)

    // Closing after reading one leaf refuses the next read immediately.
    const second = await openArchive(bytes, ownerKeyResolver(OWNER))
    const reader = second.open(`${SECRET}/big.bin`).getReader()
    assert.strictEqual((await reader.read()).done, false)
    second.close()
    await fails(reader.read(), 'archive-closed')
  })

  test("cancelling one file's stream stops its range read and leaves another file's read running", async () => {
    const { bytes } = await seal(TREE)
    const { source, gates, control, waitForGates } = controllableSource(bytes)
    const archive = await openArchive(source, ownerKeyResolver(OWNER))
    control.gating = true
    const big = archive.open(`${SECRET}/big.bin`).getReader()
    const pendingBig = big.read().catch(() => undefined)
    await waitForGates(1)
    const small = readAll(archive, `${SECRET}/a.txt`)
    await waitForGates(2)
    await big.cancel()
    await pendingBig
    for (const gate of gates) gate.release()
    assert.strictEqual(text(await small), 'alpha')
    await gates[0]?.onCancel
    assert.strictEqual(gates[0]?.cancelled, true)
    assert.strictEqual(gates[1]?.cancelled, false)
    archive.close()
  })

  test("checks each leaf section's varint and CID, as the unpacker does", async () => {
    const { plan } = await seal({ d: null, 'd/a': 'alpha' })
    const { source } = memoryInput({ d: null, 'd/a': 'alpha' })
    const inner = await collect(emitInnerCar(plan, source))
    const leaf = plan.layout.leaves[0]
    assert.ok(leaf != null)
    // The last byte of the leaf's CID on the wire; the directory still links the right one.
    inner[leaf.dataOffset - 1] ^= 1
    const { envelope } = await encrypt([inner], {
      contentLength: inner.length,
      credentials: { owner: OWNER },
      dataSets: [],
    })
    const archive = await openArchive(
      await collect(envelope),
      ownerKeyResolver(OWNER)
    )
    await fails(readAll(archive, 'd/a'), 'not-metadata-first')
    archive.close()
  })

  test('refuses a batch smaller than one leaf, an empty plaintext, and an envelope with no labels, before asking for a key', async () => {
    const { bytes } = await seal(TREE)
    await expect(
      openArchive(bytes, ownerKeyResolver(OWNER), { maxBatchBytes: 1024 })
    ).rejects.toThrow(RangeError)
    await expect(
      openArchive(bytes, ownerKeyResolver(OWNER), {
        maxBatchBytes: 1049000.5,
      })
    ).rejects.toThrow(RangeError)
    const { resolve, seen } = watched(ownerKeyResolver(OWNER))
    const empty = fee.encrypt({
      cek: new Uint8Array(randomBytes(32)),
      contentLength: 0,
      contentType: CAR_CONTENT_TYPE,
      appMetadata: { 'foc/v': '2' },
    })
    await fails(
      openArchive(
        await collect(new Blob([]).stream().pipeThrough(empty)),
        resolve
      ),
      'not-encrypted'
    )
    assert.strictEqual(seen.key, undefined)
    const unlabeled = fee.encrypt({
      cek: new Uint8Array(randomBytes(32)),
      contentLength: 5,
      contentType: CAR_CONTENT_TYPE,
    })
    await fails(
      openArchive(
        await collect(
          new Blob([new Uint8Array(5)]).stream().pipeThrough(unlabeled)
        ),
        ownerKeyResolver(OWNER)
      ),
      'not-encrypted'
    )
  })

  test('a file stream closes with its last leaf, without another read', async () => {
    const { bytes } = await seal(TREE)
    const archive = await openArchive(bytes, ownerKeyResolver(OWNER))
    const reader = archive.open(`${SECRET}/a.txt`).getReader()
    const { value } = await reader.read()
    assert.strictEqual(text(value), 'alpha')
    await reader.closed
    archive.close()
  })

  test('reads a repeated chunk once, not once per repeat', async () => {
    const chunk = new Uint8Array(randomBytes(1024 * 1024))
    const repeated = new Uint8Array(8 * chunk.length)
    for (let i = 0; i < 8; i++) repeated.set(chunk, i * chunk.length)
    const { bytes } = await seal({ 'zeros.bin': repeated })
    const { source, counter } = rangeSource(bytes)
    let requests = 0
    const counting: RandomAccessSource = {
      size: source.size,
      openRange(offset, length) {
        requests++
        return source.openRange(offset, length)
      },
    }
    const archive = await openArchive(counting, ownerKeyResolver(OWNER))
    const before = { requests, served: counter.served }
    const read = await readAll(archive, 'zeros.bin')
    assert.ok(sameBytes(read, repeated))
    assert.strictEqual(requests - before.requests, 1)
    assert.ok(counter.served - before.served < 2 * chunk.length)
    archive.close()
  })
})
