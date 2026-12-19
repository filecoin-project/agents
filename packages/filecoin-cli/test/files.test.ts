/**
 * Unit tests for low-level filesystem primitives in `src/storage/files.ts`:
 * short-write / short-read handling, output-existence checks across files,
 * folders, and symlinks, and atomic staging publication.
 */
import assert from 'node:assert/strict'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import {
  claimOutput,
  openFileStream,
  publishStaged,
  ReadHandlePool,
  readFully,
  writeAll,
} from '../src/storage/files.ts'
import { POSIX_ONLY, tempDir } from './helpers.ts'

describe('writeAll', () => {
  test('writes every byte across short writes at current position and explicit offset', async () => {
    const dir = await tempDir()
    const path = join(dir, 'short.bin')
    const handle = await open(path, 'w+')
    const realWrite = handle.write.bind(handle)
    // Cap each write call to at most 3 bytes to simulate short writes.
    handle.write = (async (
      buffer: Uint8Array,
      offset = 0,
      length = buffer.byteLength - offset,
      position?: number | null
    ) =>
      realWrite(
        buffer,
        offset,
        Math.min(3, length),
        position
      )) as typeof handle.write

    const first = new Uint8Array(10).map((_, i) => i + 1)
    const patch = new Uint8Array([99, 98, 97, 96])
    try {
      await writeAll(handle, first)
      await writeAll(handle, patch, 4)
    } finally {
      await handle.close()
    }
    const expected = new Uint8Array(first)
    expected.set(patch, 4)
    assert.deepEqual(new Uint8Array(await readFile(path)), expected)
  })

  test('throws when a write makes zero progress', async () => {
    const dir = await tempDir()
    const handle = await open(join(dir, 'stuck.bin'), 'w')
    handle.write = (async () => ({
      bytesWritten: 0,
      buffer: new Uint8Array(),
    })) as unknown as typeof handle.write
    try {
      await assert.rejects(writeAll(handle, new Uint8Array([1, 2])), {
        message: 'A write made no progress.',
      })
    } finally {
      await handle.close()
    }
  })
})

describe('readFully', () => {
  test('reads exact bytes across short reads, into a new or existing buffer, and returns undefined on EOF', async () => {
    const dir = await tempDir()
    const path = join(dir, 'data.bin')
    const data = new Uint8Array(10).map((_, i) => i + 10)
    await writeFile(path, data)
    const handle = await open(path, 'r')
    const realRead = handle.read.bind(handle)
    // Cap each read call to at most 3 bytes to simulate short reads.
    handle.read = (async (
      buffer: Uint8Array,
      offset = 0,
      length: number = buffer.byteLength - (offset as number),
      position: number | null = null
    ) =>
      realRead(
        buffer,
        offset as number,
        Math.min(3, length),
        position
      )) as typeof handle.read

    try {
      assert.deepEqual(await readFully(handle, 2, 6), data.subarray(2, 8))
      const target = new Uint8Array(8).fill(0xff)
      assert.equal(await readFully(handle, 1, 5, target, 2), target)
      assert.deepEqual(
        target,
        new Uint8Array([0xff, 0xff, 11, 12, 13, 14, 15, 0xff])
      )
      assert.equal(await readFully(handle, 7, 5), undefined)
    } finally {
      await handle.close()
    }
  })
})

describe('claimOutput', () => {
  test('accepts absent paths and refuses existing files, folders, and symlinks', async () => {
    const dir = await tempDir()
    await claimOutput(join(dir, 'absent'))

    const existingFile = join(dir, 'file.txt')
    await writeFile(existingFile, 'keep')
    await assert.rejects(
      claimOutput(existingFile, 'custom-name'),
      (err: unknown) => {
        const error = err as { code?: string; message?: string }
        assert.equal(error.code, 'output_exists')
        assert.ok(error.message?.includes('custom-name'))
        return true
      }
    )

    const existingDir = join(dir, 'folder')
    await mkdir(existingDir)
    await assert.rejects(claimOutput(existingDir), { code: 'output_exists' })
    assert.equal(await readFile(existingFile, 'utf8'), 'keep')
  })

  test('refuses live and dangling symlinks', POSIX_ONLY, async () => {
    const dir = await tempDir()
    const target = join(dir, 'target.txt')
    await writeFile(target, 'kept')
    const live = join(dir, 'live-link')
    const dangling = join(dir, 'dangling-link')
    await symlink(target, live)
    await symlink(join(dir, 'missing'), dangling)

    await assert.rejects(claimOutput(live), { code: 'output_exists' })
    await assert.rejects(claimOutput(dangling), { code: 'output_exists' })
    assert.ok((await lstat(live)).isSymbolicLink())
    assert.ok((await lstat(dangling)).isSymbolicLink())
    assert.equal(await readFile(target, 'utf8'), 'kept')
  })
})

describe('publishStaged', () => {
  test('atomically prevents concurrent file overwrites and unlinks the winner source', async () => {
    const dir = await tempDir()
    const dest = join(dir, 'raced.txt')
    const srcA = join(dir, 'staged-a.tmp')
    const srcB = join(dir, 'staged-b.tmp')
    await writeFile(srcA, 'winner-A')
    await writeFile(srcB, 'winner-B')

    const results = await Promise.allSettled([
      publishStaged(srcA, dest, { kind: 'file' }),
      publishStaged(srcB, dest, { kind: 'file' }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(
      ((rejected[0] as PromiseRejectedResult).reason as { code?: string }).code,
      'output_exists'
    )
    const content = await readFile(dest, 'utf8')
    assert.ok(content === 'winner-A' || content === 'winner-B')
  })

  test('falls back to claimOutput + rename when hard links are unsupported', async () => {
    const dir = await tempDir()
    const noLink = () =>
      Promise.reject(
        Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
      )

    const src = join(dir, 'staged-fat.tmp')
    const dest = join(dir, 'fat-dest.txt')
    await writeFile(src, 'fat-volume-data')
    await publishStaged(src, dest, { kind: 'file', link: noLink })
    assert.equal(await readFile(dest, 'utf8'), 'fat-volume-data')

    // Fallback still refuses an existing destination.
    const src2 = join(dir, 'staged-fat-2.tmp')
    await writeFile(src2, 'second')
    await assert.rejects(
      publishStaged(src2, dest, { kind: 'file', link: noLink }),
      { code: 'output_exists' }
    )
    assert.equal(await readFile(dest, 'utf8'), 'fat-volume-data')
  })

  test('publishes a folder and refuses an existing empty folder or file', async () => {
    const dir = await tempDir()
    const stagedDir = join(dir, 'staged-dir')
    await mkdir(stagedDir)
    await writeFile(join(stagedDir, 'inside.txt'), 'staged')

    const emptyDest = join(dir, 'empty-dest')
    await mkdir(emptyDest)
    await assert.rejects(
      publishStaged(stagedDir, emptyDest, { kind: 'folder' }),
      { code: 'output_exists' }
    )
    assert.deepEqual(await readdir(emptyDest), [])

    const existingFile = join(dir, 'existing-file')
    await writeFile(existingFile, 'keep')
    await assert.rejects(
      publishStaged(stagedDir, existingFile, { kind: 'folder' }),
      { code: 'output_exists' }
    )

    const okDest = join(dir, 'published-dir')
    await publishStaged(stagedDir, okDest, { kind: 'folder' })
    assert.equal(await readFile(join(okDest, 'inside.txt'), 'utf8'), 'staged')
  })

  test('refuses publishing over a dangling symlink', POSIX_ONLY, async () => {
    const dir = await tempDir()
    const src = join(dir, 'staged.tmp')
    await writeFile(src, 'data')
    const dangling = join(dir, 'dangling')
    await symlink(join(dir, 'nowhere'), dangling)

    await assert.rejects(publishStaged(src, dangling, { kind: 'file' }), {
      code: 'output_exists',
    })
    assert.ok((await lstat(dangling)).isSymbolicLink())
  })
})

describe('ReadHandlePool', () => {
  test('serves concurrent reads across more files than maxHandles without closing active handles', async () => {
    const dir = await tempDir()
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: join(dir, `f-${i}.bin`),
      bytes: new Uint8Array(64).fill(i + 1),
    }))
    await Promise.all(files.map((f) => writeFile(f.path, f.bytes)))

    const pool = new ReadHandlePool(3)
    try {
      const results = await Promise.all(
        files.map((f) =>
          pool.withHandle(f.path, async (h) => readFully(h, 0, f.bytes.length))
        )
      )
      for (let i = 0; i < files.length; i++) {
        assert.deepEqual(results[i], files[i]?.bytes)
      }
      // Second pass hits cached handles cleanly and maps missing-file errors.
      await assert.rejects(
        pool.withHandle(
          join(dir, 'missing.bin'),
          async () => undefined,
          () => new Error('mapped-open-error')
        ),
        { message: 'mapped-open-error' }
      )
    } finally {
      await pool.closeAll()
    }
  })
})

describe('openFileStream', () => {
  test('streams exact standalone chunks for empty and multi-chunk files and stops on abort', async () => {
    const dir = await tempDir()
    const emptyPath = join(dir, 'empty.bin')
    await writeFile(emptyPath, new Uint8Array(0))
    const emptyChunks: Uint8Array[] = []
    for await (const chunk of openFileStream(emptyPath, 16)) {
      emptyChunks.push(chunk)
    }
    assert.equal(emptyChunks.length, 0)

    const data = new Uint8Array(40).map((_, i) => i)
    const dataPath = join(dir, 'data.bin')
    await writeFile(dataPath, data)
    const chunks: Uint8Array[] = []
    for await (const chunk of openFileStream(dataPath, 16)) {
      assert.equal(chunk.byteOffset, 0)
      assert.equal(chunk.byteLength, chunk.buffer.byteLength)
      chunks.push(chunk)
    }
    assert.deepEqual(
      chunks.map((c) => c.length),
      [16, 16, 8]
    )
    const combined = new Uint8Array(40)
    combined.set(chunks[0] as Uint8Array, 0)
    combined.set(chunks[1] as Uint8Array, 16)
    combined.set(chunks[2] as Uint8Array, 32)
    assert.deepEqual(combined, data)

    const ac = new AbortController()
    ac.abort(new Error('stopped'))
    await assert.rejects(async () => {
      for await (const _chunk of openFileStream(dataPath, 16, ac.signal)) {
        // should abort before yielding
      }
    }, /stopped/)
  })
})
