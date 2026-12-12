import { murmur3128 } from '@multiformats/murmur3'
import { assert, describe, expect, it } from 'vitest'
import {
  encodeHamtBitfield,
  HamtBucket,
  hamtPrefix,
  hamtPrefixLength,
  hamtSlotForKey,
  hamtSlotFromHash,
  murmur3X6464,
  murmur3X64128,
} from '../src/hamt.ts'
import { encodeUtf8 } from '../src/wire.ts'

describe('Murmur3 and HAMT helpers', () => {
  it('matches @multiformats/murmur3 across lengths 0..64 and UTF-8 names', async () => {
    const inputs: Uint8Array[] = []
    for (let len = 0; len <= 64; len++) {
      const buf = new Uint8Array(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 37 + len) & 0xff
      inputs.push(buf)
      // All-0xff and all-0x80 inputs stress every carry bit in 32-bit 64-bit math.
      inputs.push(new Uint8Array(len).fill(0xff))
      inputs.push(new Uint8Array(len).fill(0x80))
    }
    for (const name of [
      '',
      'a',
      'index.html',
      'file-1234-xxxxxxxx.txt',
      'café.md',
      '日本語/テスト',
      '🚀',
    ]) {
      inputs.push(encodeUtf8(name))
    }

    for (const input of inputs) {
      const expected = (await murmur3128.digest(input)).digest
      const actual = murmur3X64128(input)
      assert.deepEqual(actual, expected)
      assert.deepEqual(murmur3X6464(input), expected.subarray(0, 8))
    }
  })

  it('encodes HAMT bitfields in big-endian without leading zeros', () => {
    assert.deepEqual(encodeHamtBitfield([]), new Uint8Array(0))
    assert.deepEqual(encodeHamtBitfield([0]), new Uint8Array([0x01]))
    assert.deepEqual(encodeHamtBitfield([5]), new Uint8Array([0x20]))
    assert.deepEqual(encodeHamtBitfield([8]), new Uint8Array([0x01, 0x00]))
    assert.deepEqual(encodeHamtBitfield([0, 8]), new Uint8Array([0x01, 0x01]))

    const bf255 = encodeHamtBitfield([255])
    assert.strictEqual(bf255.length, 32)
    assert.strictEqual(bf255[0], 0x80)
    for (let i = 1; i < 32; i++) assert.strictEqual(bf255[i], 0)
  })

  it('computes consistent HAMT prefixes and slots', () => {
    assert.strictEqual(hamtPrefixLength(16), 1)
    assert.strictEqual(hamtPrefixLength(256), 2)
    assert.strictEqual(hamtPrefixLength(1024), 3)
    assert.strictEqual(hamtPrefix(10, 256), '0A')
    assert.strictEqual(hamtPrefix(255, 256), 'FF')

    const key = encodeUtf8('hello.txt')
    const hash = murmur3X6464(key)
    for (let level = 0; level < 8; level++) {
      assert.strictEqual(
        hamtSlotForKey(key, level, 256),
        hamtSlotFromHash(hash, level, 256)
      )
    }
  })

  it('extends HAMT hash stream past 64 bits and enforces fanout and slot caps', async () => {
    const key = encodeUtf8('deep-key.txt')
    // Independently compute rounds 0..2 using @multiformats/murmur3 (same hash
    // primitive as hamt-sharding's InfiniteHash) and verify across byte-aligned
    // (fanout 256) and straddling-boundary (fanout 8, 32) bit widths.
    const rounds = [
      (await murmur3128.digest(key)).digest.subarray(0, 8),
      (await murmur3128.digest(new Uint8Array([...key, 1]))).digest.subarray(
        0,
        8
      ),
      (await murmur3128.digest(new Uint8Array([...key, 2]))).digest.subarray(
        0,
        8
      ),
    ]
    const expectedSlot = (level: number, bits: number): number => {
      let value = 0
      const start = level * bits
      for (let i = 0; i < bits; i++) {
        const pos = start + i
        const hash = rounds[pos >>> 6] as Uint8Array
        const bitInRound = pos & 63
        const bit =
          ((hash[bitInRound >>> 3] as number) >>> (7 - (bitInRound & 7))) & 1
        value = value * 2 + bit
      }
      return value
    }

    for (const bits of [3, 5, 8]) {
      const fanout = 1 << bits
      const maxLevel = Math.floor(192 / bits)
      for (let level = 0; level < maxLevel; level++) {
        assert.strictEqual(
          hamtSlotForKey(key, level, fanout),
          expectedSlot(level, bits)
        )
      }
    }

    // Fanout > 1024, negative levels, and out-of-range bitfield slots are rejected
    expect(() => hamtPrefixLength(2048)).toThrow()
    expect(() => new HamtBucket(11)).toThrow()
    expect(() => hamtSlotForKey(key, -1, 256)).toThrow()
    expect(() => hamtSlotFromHash(rounds[0] as Uint8Array, -1, 256)).toThrow()
    expect(() => encodeHamtBitfield([-1])).toThrow()
    expect(() => encodeHamtBitfield([1024])).toThrow()
    expect(() => encodeHamtBitfield([1.5])).toThrow()
  })

  it('splits colliding keys into nested HAMT buckets', () => {
    // With bits = 1 (fanout 2), 100 keys force multi-level splits.
    const bucket = new HamtBucket<number>(1)
    for (let i = 0; i < 100; i++) {
      bucket.put(`key-${i}`, i)
    }
    const collected = new Map<string, number>()
    const walk = (b: HamtBucket<number>): void => {
      for (const [, child] of b.entries()) {
        if (child.kind === 'bucket') walk(child)
        else collected.set(child.key, child.value)
      }
    }
    walk(bucket)
    assert.strictEqual(collected.size, 100)
    for (let i = 0; i < 100; i++) {
      assert.strictEqual(collected.get(`key-${i}`), i)
    }
  })
})
