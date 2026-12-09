/**
 * Zero-dependency MurmurHash3 x64-128 and x64-64 hashing.
 *
 * Digests are returned in big-endian `h1 || h2` byte order, matching
 * `@multiformats/murmur3` and Go's `spaolacci/murmur3`.
 *
 * @see https://github.com/aappleby/smhasher/blob/master/src/MurmurHash3.cpp
 * @module
 */

const MASK64 = 0xffff_ffff_ffff_ffffn
const C1 = 0x87c3_7b91_1142_53d5n
const C2 = 0x4cf5_ad43_2745_937fn
const FMIX1 = 0xff51_afd7_ed55_8ccdn
const FMIX2 = 0xc4ce_b9fe_1a85_ec53n

function rotl64(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK64
}

function fmix64(k: bigint): bigint {
  k ^= k >> 33n
  k = BigInt.asUintN(64, k * FMIX1)
  k ^= k >> 33n
  k = BigInt.asUintN(64, k * FMIX2)
  k ^= k >> 33n
  return k
}

function readU64LE(bytes: Uint8Array, offset: number): bigint {
  const lo =
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  const hi =
    ((bytes[offset + 4] as number) |
      ((bytes[offset + 5] as number) << 8) |
      ((bytes[offset + 6] as number) << 16) |
      ((bytes[offset + 7] as number) << 24)) >>>
    0
  return (BigInt(hi) << 32n) | BigInt(lo)
}

function writeU64BE(out: Uint8Array, offset: number, value: bigint): void {
  const hi = Number(value >> 32n)
  const lo = Number(value & 0xffff_ffffn)
  out[offset] = (hi >>> 24) & 0xff
  out[offset + 1] = (hi >>> 16) & 0xff
  out[offset + 2] = (hi >>> 8) & 0xff
  out[offset + 3] = hi & 0xff
  out[offset + 4] = (lo >>> 24) & 0xff
  out[offset + 5] = (lo >>> 16) & 0xff
  out[offset + 6] = (lo >>> 8) & 0xff
  out[offset + 7] = lo & 0xff
}

function murmur3X64(key: Uint8Array, seed: number, outLen: 8 | 16): Uint8Array {
  let h1 = BigInt(seed >>> 0)
  let h2 = h1
  const length = key.length
  const tailLen = length & 15
  const end = length - tailLen

  for (let base = 0; base < end; base += 16) {
    let k1 = readU64LE(key, base)
    let k2 = readU64LE(key, base + 8)

    k1 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k1 * C1), 31n) * C2)
    h1 ^= k1
    h1 = BigInt.asUintN(64, (rotl64(h1, 27n) + h2) * 5n + 0x52dc_e729n)

    k2 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k2 * C2), 33n) * C1)
    h2 ^= k2
    h2 = BigInt.asUintN(64, (rotl64(h2, 31n) + h1) * 5n + 0x3849_5ab5n)
  }

  if (tailLen > 0) {
    let k1 = 0n
    let k2 = 0n
    for (let i = tailLen - 1; i >= 8; i--) {
      k2 = (k2 << 8n) | BigInt(key[end + i] as number)
    }
    if (tailLen > 8) {
      k2 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k2 * C2), 33n) * C1)
      h2 ^= k2
    }
    for (let i = Math.min(tailLen, 8) - 1; i >= 0; i--) {
      k1 = (k1 << 8n) | BigInt(key[end + i] as number)
    }
    k1 = BigInt.asUintN(64, rotl64(BigInt.asUintN(64, k1 * C1), 31n) * C2)
    h1 ^= k1
  }

  const lenBig = BigInt(length)
  h1 ^= lenBig
  h2 ^= lenBig

  h1 = BigInt.asUintN(64, h1 + h2)
  h2 = BigInt.asUintN(64, h2 + h1)

  h1 = fmix64(h1)
  h2 = fmix64(h2)

  h1 = BigInt.asUintN(64, h1 + h2)
  const out = new Uint8Array(outLen)
  writeU64BE(out, 0, h1)
  if (outLen === 16) {
    h2 = BigInt.asUintN(64, h2 + h1)
    writeU64BE(out, 8, h2)
  }
  return out
}

/**
 * Compute the 128-bit MurmurHash3 x64 digest of `key`, returned as 16 bytes
 * in big-endian `h1 || h2` order (matching `@multiformats/murmur3` and Go's
 * `spaolacci/murmur3`).
 *
 * @param key - Input bytes to hash.
 * @param seed - Optional 32-bit unsigned seed (defaults to `0`).
 */
export function murmur3X64128(key: Uint8Array, seed = 0): Uint8Array {
  return murmur3X64(key, seed, 16)
}

/**
 * Compute the 64-bit Murmur3-x64-64 hash used by UnixFS HAMT directories
 * (the first 8 bytes of {@link murmur3X64128}).
 *
 * @param key - Input bytes to hash.
 */
export function murmur3X6464(key: Uint8Array): Uint8Array {
  return murmur3X64(key, 0, 8)
}
