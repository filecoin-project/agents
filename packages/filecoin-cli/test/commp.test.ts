import * as Piece from '@filoz/synapse-core/piece'
import { describe, expect, it } from 'vitest'
import {
  calculatePieceCid,
  commpBackend,
  createPieceHasher,
  pieceCidTransformStream,
} from '../src/storage/commp.ts'

/** Deterministic pseudo-random bytes for reproducible CommP parity checks. */
function patternBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = (i * 31 + 17) & 0xff
  }
  return out
}

/** Yield `data` in chunks of `chunkSize`, interleaving empty chunks. */
async function* chunked(
  data: Uint8Array,
  chunkSize: number
): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield new Uint8Array(0)
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    yield data.subarray(offset, Math.min(offset + chunkSize, data.length))
  }
  yield new Uint8Array(0)
}

/** Create a ReadableStream yielding `data` in chunks of `chunkSize`. */
function toStream(
  data: Uint8Array,
  chunkSize: number
): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.length) {
        controller.close()
        return
      }
      const end = Math.min(offset + chunkSize, data.length)
      controller.enqueue(data.subarray(offset, end))
      offset = end
    },
  })
}

describe('commp native helpers', () => {
  it('matches synapse-core Piece.calculate across sizes and input kinds', async () => {
    for (const size of [1, 127, 128, 4096, 2 * 1024 * 1024 + 333]) {
      const data = patternBytes(size)
      const expected = await Piece.calculate(data)

      const fromBytes = await calculatePieceCid(data)
      expect(fromBytes.toString()).toBe(expected.toString())
      expect(Piece.is(fromBytes)).toBe(true)

      const fromIterable = await calculatePieceCid(chunked(data, 65_536))
      expect(fromIterable.toString()).toBe(expected.toString())

      const fromStream = await calculatePieceCid(toStream(data, 131_072))
      expect(fromStream.toString()).toBe(expected.toString())
    }
  })

  it('supports incremental writes, count, reset, and idempotent free', async () => {
    const first = patternBytes(5000)
    const second = patternBytes(12_345)
    const expectedFirst = (await Piece.calculate(first)).toString()
    const expectedSecond = (await Piece.calculate(second)).toString()

    const hasher = createPieceHasher()
    try {
      await hasher.writeAsync(first.subarray(0, 1000))
      hasher.write(first.subarray(1000))
      expect(hasher.count()).toBe(BigInt(first.length))
      expect((await hasher.digestAsync()).toString()).toBe(expectedFirst)

      hasher.reset()
      expect(hasher.count()).toBe(0n)
      await hasher.writeAsync(second)
      expect(hasher.digest().toString()).toBe(expectedSecond)
    } finally {
      hasher.free()
      hasher.free()
    }
  })

  it('computes PieceCID through pieceCidTransformStream without altering bytes', async () => {
    const data = patternBytes(1024 * 1024 + 77)
    const expected = (await Piece.calculate(data)).toString()
    const { transform, result } = pieceCidTransformStream()

    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of toStream(data, 64 * 1024).pipeThrough(
      transform
    )) {
      chunks.push(chunk)
      total += chunk.length
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }

    expect(merged).toEqual(data)
    expect((await result).toString()).toBe(expected)
  })

  it('cleans up cleanly when aborted mid-stream', async () => {
    const controller = new AbortController()
    const source = new ReadableStream<Uint8Array>({
      pull(streamController) {
        streamController.enqueue(patternBytes(256 * 1024))
        controller.abort(new Error('stopped'))
      },
    })
    await expect(calculatePieceCid(source, controller.signal)).rejects.toThrow(
      'stopped'
    )

    const { transform, result } = pieceCidTransformStream()
    const reader = toStream(patternBytes(1024 * 1024), 64 * 1024)
      .pipeThrough(transform)
      .getReader()
    await reader.read()
    await reader.cancel(new Error('downstream cancelled'))
    await expect(result).rejects.toThrow('downstream cancelled')
  })

  it('reports the active backend', () => {
    expect(commpBackend().length).toBeGreaterThan(0)
  })
})
