/**
 * Zero-dependency MurmurHash3 x64-128 and x64-64 hashing using 32-bit integer
 * arithmetic (`Math.imul` and bitwise operations, zero `BigInt` allocations).
 *
 * Digests are returned in big-endian `h1 || h2` byte order, matching
 * `@multiformats/murmur3` and Go's `spaolacci/murmur3`.
 *
 * @see https://github.com/aappleby/smhasher/blob/master/src/MurmurHash3.cpp
 * @module
 */

// Murmur3-x64-128 64-bit constants split into 32-bit (lo, hi) words plus
// 16-bit low halves for exact unsigned 64-bit multiplication via Math.imul.
const C1_HI = 0x87c3_7b91 | 0
const C1_LO = 0x1142_53d5 | 0
const C1_L0 = 0x53d5
const C1_L1 = 0x1142

const C2_HI = 0x4cf5_ad43 | 0
const C2_LO = 0x2745_937f | 0
const C2_L0 = 0x937f
const C2_L1 = 0x2745

const FMIX1_HI = 0xff51_afd7 | 0
const FMIX1_LO = 0xed55_8ccd | 0
const FMIX1_L0 = 0x8ccd
const FMIX1_L1 = 0xed55

const FMIX2_HI = 0xc4ce_b9fe | 0
const FMIX2_LO = 0x1a85_ec53 | 0
const FMIX2_L0 = 0xec53
const FMIX2_L1 = 0x1a85

const MIX_H1_C = 0x52dc_e729 | 0
const MIX_H2_C = 0x3849_5ab5 | 0

/**
 * Upper 32 bits of the unsigned 64-bit product `(aHi:aLo) * (cHi:cLo) mod 2^64`.
 * Pair with `Math.imul(aLo, cLo)` for the lower 32 bits.
 */
function mul64Hi(
  aLo: number,
  aHi: number,
  cLo: number,
  cHi: number,
  cL0: number,
  cL1: number
): number {
  const a0 = aLo & 0xffff
  const a1 = aLo >>> 16
  const p00 = Math.imul(a0, cL0)
  const p01 = Math.imul(a0, cL1)
  const p10 = Math.imul(a1, cL0)
  const p11 = Math.imul(a1, cL1)
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff)
  return (
    ((mid >>> 16) +
      (p01 >>> 16) +
      (p10 >>> 16) +
      p11 +
      Math.imul(aHi, cLo) +
      Math.imul(aLo, cHi)) |
    0
  )
}

function writeU64BE32(
  out: Uint8Array,
  offset: number,
  lo: number,
  hi: number
): void {
  out[offset] = hi >>> 24
  out[offset + 1] = (hi >>> 16) & 0xff
  out[offset + 2] = (hi >>> 8) & 0xff
  out[offset + 3] = hi & 0xff
  out[offset + 4] = lo >>> 24
  out[offset + 5] = (lo >>> 16) & 0xff
  out[offset + 6] = (lo >>> 8) & 0xff
  out[offset + 7] = lo & 0xff
}

function murmur3X64Write(
  key: Uint8Array,
  seed: number,
  out: Uint8Array
): Uint8Array {
  let h1Lo = seed | 0
  let h1Hi = 0
  let h2Lo = h1Lo
  let h2Hi = 0
  const length = key.length
  const tailLen = length & 15
  const end = length - tailLen

  for (let base = 0; base < end; base += 16) {
    let k1Lo =
      (key[base] as number) |
      ((key[base + 1] as number) << 8) |
      ((key[base + 2] as number) << 16) |
      ((key[base + 3] as number) << 24)
    let k1Hi =
      (key[base + 4] as number) |
      ((key[base + 5] as number) << 8) |
      ((key[base + 6] as number) << 16) |
      ((key[base + 7] as number) << 24)
    let k2Lo =
      (key[base + 8] as number) |
      ((key[base + 9] as number) << 8) |
      ((key[base + 10] as number) << 16) |
      ((key[base + 11] as number) << 24)
    let k2Hi =
      (key[base + 12] as number) |
      ((key[base + 13] as number) << 8) |
      ((key[base + 14] as number) << 16) |
      ((key[base + 15] as number) << 24)

    // k1 = rotl64(k1 * C1, 31) * C2; h1 ^= k1
    k1Hi = mul64Hi(k1Lo, k1Hi, C1_LO, C1_HI, C1_L0, C1_L1)
    k1Lo = Math.imul(k1Lo, C1_LO)
    let rotHi = (k1Hi << 31) | (k1Lo >>> 1)
    k1Lo = (k1Lo << 31) | (k1Hi >>> 1)
    k1Hi = rotHi
    k1Hi = mul64Hi(k1Lo, k1Hi, C2_LO, C2_HI, C2_L0, C2_L1)
    k1Lo = Math.imul(k1Lo, C2_LO)
    h1Lo ^= k1Lo
    h1Hi ^= k1Hi

    // h1 = (rotl64(h1, 27) + h2) * 5 + 0x52dce729
    rotHi = (h1Hi << 27) | (h1Lo >>> 5)
    h1Lo = (h1Lo << 27) | (h1Hi >>> 5)
    h1Hi = rotHi
    let sumLo = (h1Lo + h2Lo) | 0
    h1Hi = (h1Hi + h2Hi + (sumLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
    h1Lo = sumLo
    let s4Lo = h1Lo << 2
    let s4Hi = (h1Hi << 2) | (h1Lo >>> 30)
    sumLo = (s4Lo + h1Lo) | 0
    let s5Hi = (s4Hi + h1Hi + (sumLo >>> 0 < s4Lo >>> 0 ? 1 : 0)) | 0
    let cLo = (sumLo + MIX_H1_C) | 0
    h1Hi = (s5Hi + (cLo >>> 0 < sumLo >>> 0 ? 1 : 0)) | 0
    h1Lo = cLo

    // k2 = rotl64(k2 * C2, 33) * C1; h2 ^= k2
    k2Hi = mul64Hi(k2Lo, k2Hi, C2_LO, C2_HI, C2_L0, C2_L1)
    k2Lo = Math.imul(k2Lo, C2_LO)
    rotHi = (k2Lo << 1) | (k2Hi >>> 31)
    k2Lo = (k2Hi << 1) | (k2Lo >>> 31)
    k2Hi = rotHi
    k2Hi = mul64Hi(k2Lo, k2Hi, C1_LO, C1_HI, C1_L0, C1_L1)
    k2Lo = Math.imul(k2Lo, C1_LO)
    h2Lo ^= k2Lo
    h2Hi ^= k2Hi

    // h2 = (rotl64(h2, 31) + h1) * 5 + 0x38495ab5
    rotHi = (h2Hi << 31) | (h2Lo >>> 1)
    h2Lo = (h2Lo << 31) | (h2Hi >>> 1)
    h2Hi = rotHi
    sumLo = (h2Lo + h1Lo) | 0
    h2Hi = (h2Hi + h1Hi + (sumLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
    h2Lo = sumLo
    s4Lo = h2Lo << 2
    s4Hi = (h2Hi << 2) | (h2Lo >>> 30)
    sumLo = (s4Lo + h2Lo) | 0
    s5Hi = (s4Hi + h2Hi + (sumLo >>> 0 < s4Lo >>> 0 ? 1 : 0)) | 0
    cLo = (sumLo + MIX_H2_C) | 0
    h2Hi = (s5Hi + (cLo >>> 0 < sumLo >>> 0 ? 1 : 0)) | 0
    h2Lo = cLo
  }

  if (tailLen > 0) {
    const t = end
    if (tailLen > 8) {
      let k2Lo = key[t + 8] as number
      if (tailLen > 9) k2Lo |= (key[t + 9] as number) << 8
      if (tailLen > 10) k2Lo |= (key[t + 10] as number) << 16
      if (tailLen > 11) k2Lo |= (key[t + 11] as number) << 24
      let k2Hi = 0
      if (tailLen > 12) k2Hi = key[t + 12] as number
      if (tailLen > 13) k2Hi |= (key[t + 13] as number) << 8
      if (tailLen > 14) k2Hi |= (key[t + 14] as number) << 16

      k2Hi = mul64Hi(k2Lo, k2Hi, C2_LO, C2_HI, C2_L0, C2_L1)
      k2Lo = Math.imul(k2Lo, C2_LO)
      const rk2Hi = (k2Lo << 1) | (k2Hi >>> 31)
      k2Lo = (k2Hi << 1) | (k2Lo >>> 31)
      k2Hi = rk2Hi
      k2Hi = mul64Hi(k2Lo, k2Hi, C1_LO, C1_HI, C1_L0, C1_L1)
      k2Lo = Math.imul(k2Lo, C1_LO)
      h2Lo ^= k2Lo
      h2Hi ^= k2Hi
    }

    let k1Lo = key[t] as number
    let k1Hi = 0
    if (tailLen >= 8) {
      k1Lo |=
        ((key[t + 1] as number) << 8) |
        ((key[t + 2] as number) << 16) |
        ((key[t + 3] as number) << 24)
      k1Hi =
        (key[t + 4] as number) |
        ((key[t + 5] as number) << 8) |
        ((key[t + 6] as number) << 16) |
        ((key[t + 7] as number) << 24)
    } else {
      if (tailLen > 1) k1Lo |= (key[t + 1] as number) << 8
      if (tailLen > 2) k1Lo |= (key[t + 2] as number) << 16
      if (tailLen > 3) k1Lo |= (key[t + 3] as number) << 24
      if (tailLen > 4) k1Hi = key[t + 4] as number
      if (tailLen > 5) k1Hi |= (key[t + 5] as number) << 8
      if (tailLen > 6) k1Hi |= (key[t + 6] as number) << 16
    }

    k1Hi = mul64Hi(k1Lo, k1Hi, C1_LO, C1_HI, C1_L0, C1_L1)
    k1Lo = Math.imul(k1Lo, C1_LO)
    const rk1Hi = (k1Hi << 31) | (k1Lo >>> 1)
    k1Lo = (k1Lo << 31) | (k1Hi >>> 1)
    k1Hi = rk1Hi
    k1Hi = mul64Hi(k1Lo, k1Hi, C2_LO, C2_HI, C2_L0, C2_L1)
    k1Lo = Math.imul(k1Lo, C2_LO)
    h1Lo ^= k1Lo
    h1Hi ^= k1Hi
  }

  // Finalization
  const lenLo = length | 0
  const lenHi = Math.floor(length / 0x1_0000_0000) | 0
  h1Lo ^= lenLo
  h1Hi ^= lenHi
  h2Lo ^= lenLo
  h2Hi ^= lenHi

  let sumLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (sumLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = sumLo

  sumLo = (h2Lo + h1Lo) | 0
  h2Hi = (h2Hi + h1Hi + (sumLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
  h2Lo = sumLo

  // fmix64(h1)
  h1Lo ^= h1Hi >>> 1
  h1Hi = mul64Hi(h1Lo, h1Hi, FMIX1_LO, FMIX1_HI, FMIX1_L0, FMIX1_L1)
  h1Lo = Math.imul(h1Lo, FMIX1_LO)
  h1Lo ^= h1Hi >>> 1
  h1Hi = mul64Hi(h1Lo, h1Hi, FMIX2_LO, FMIX2_HI, FMIX2_L0, FMIX2_L1)
  h1Lo = Math.imul(h1Lo, FMIX2_LO)
  h1Lo ^= h1Hi >>> 1

  // fmix64(h2)
  h2Lo ^= h2Hi >>> 1
  h2Hi = mul64Hi(h2Lo, h2Hi, FMIX1_LO, FMIX1_HI, FMIX1_L0, FMIX1_L1)
  h2Lo = Math.imul(h2Lo, FMIX1_LO)
  h2Lo ^= h2Hi >>> 1
  h2Hi = mul64Hi(h2Lo, h2Hi, FMIX2_LO, FMIX2_HI, FMIX2_L0, FMIX2_L1)
  h2Lo = Math.imul(h2Lo, FMIX2_LO)
  h2Lo ^= h2Hi >>> 1

  sumLo = (h1Lo + h2Lo) | 0
  h1Hi = (h1Hi + h2Hi + (sumLo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0
  h1Lo = sumLo

  writeU64BE32(out, 0, h1Lo, h1Hi)
  if (out.length >= 16) {
    sumLo = (h2Lo + h1Lo) | 0
    h2Hi = (h2Hi + h1Hi + (sumLo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0
    h2Lo = sumLo
    writeU64BE32(out, 8, h2Lo, h2Hi)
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
  return murmur3X64Write(key, seed, new Uint8Array(16))
}

/**
 * Compute the 64-bit Murmur3-x64-64 hash used by UnixFS HAMT directories
 * (the first 8 bytes of {@link murmur3X64128}).
 *
 * @param key - Input bytes to hash.
 */
export function murmur3X6464(key: Uint8Array): Uint8Array {
  return murmur3X64Write(key, 0, new Uint8Array(8))
}
