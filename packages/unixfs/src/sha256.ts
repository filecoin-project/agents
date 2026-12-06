/**
 * Minimal zero-dependency synchronous FIPS 180-4 SHA-256 used for small blocks
 * where WebCrypto's async bridge overhead exceeds pure-JS hashing.
 *
 * Large blocks (`> SMALL_SHA256_THRESHOLD`) stay on `crypto.subtle.digest` to
 * use hardware SHA-256 acceleration and concurrent threadpool execution.
 *
 * @see https://csrc.nist.gov/pubs/fips/180-4/upd1/final
 * @module
 */

/**
 * Maximum block byte length hashed synchronously in JS before switching to
 * hardware-accelerated WebCrypto `crypto.subtle.digest`.
 *
 * Benchmarked crossover on Node.js / V8 sits around 1.5 KiB; 1 KiB keeps
 * single-block and small-directory hashing fast without penalizing medium
 * blocks.
 *
 * @internal
 */
export const SMALL_SHA256_THRESHOLD = 1024

// FIPS 180-4 §4.2.2 round constants (first 32 bits of fractional cube roots of
// the first 64 primes).
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

// Reusable scratch buffers. Safe because `sha256Sync` is strictly synchronous
// with no callbacks or yields.
const W = new Int32Array(64)
const PAD = new Uint8Array(128)
const STATE = new Int32Array(8)

function compressBlock(data: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const o = offset + (i << 2)
    W[i] =
      ((data[o] as number) << 24) |
      ((data[o + 1] as number) << 16) |
      ((data[o + 2] as number) << 8) |
      (data[o + 3] as number)
  }
  for (let i = 16; i < 64; i++) {
    const w15 = W[i - 15] as number
    const w2 = W[i - 2] as number
    const s0 =
      ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
    const s1 =
      ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
    W[i] = ((W[i - 16] as number) + s0 + (W[i - 7] as number) + s1) | 0
  }

  let a = STATE[0] as number
  let b = STATE[1] as number
  let c = STATE[2] as number
  let d = STATE[3] as number
  let e = STATE[4] as number
  let f = STATE[5] as number
  let g = STATE[6] as number
  let h = STATE[7] as number

  for (let i = 0; i < 64; i++) {
    const s1 =
      ((e >>> 6) | (e << 26)) ^
      ((e >>> 11) | (e << 21)) ^
      ((e >>> 25) | (e << 7))
    const ch = g ^ (e & (f ^ g))
    const t1 = (h + s1 + ch + (K[i] as number) + (W[i] as number)) | 0
    const s0 =
      ((a >>> 2) | (a << 30)) ^
      ((a >>> 13) | (a << 19)) ^
      ((a >>> 22) | (a << 10))
    const maj = (a & b) | (c & (a | b))
    const t2 = (s0 + maj) | 0

    h = g
    g = f
    f = e
    e = (d + t1) | 0
    d = c
    c = b
    b = a
    a = (t1 + t2) | 0
  }

  STATE[0] = ((STATE[0] as number) + a) | 0
  STATE[1] = ((STATE[1] as number) + b) | 0
  STATE[2] = ((STATE[2] as number) + c) | 0
  STATE[3] = ((STATE[3] as number) + d) | 0
  STATE[4] = ((STATE[4] as number) + e) | 0
  STATE[5] = ((STATE[5] as number) + f) | 0
  STATE[6] = ((STATE[6] as number) + g) | 0
  STATE[7] = ((STATE[7] as number) + h) | 0
}

/**
 * Compute the 32-byte SHA-256 digest of `bytes` synchronously.
 *
 * @param bytes - Input bytes to hash.
 * @internal
 */
export function sha256Sync(bytes: Uint8Array): Uint8Array {
  // FIPS 180-4 §5.3.3 initial hash values.
  STATE[0] = 0x6a09e667 | 0
  STATE[1] = 0xbb67ae85 | 0
  STATE[2] = 0x3c6ef372 | 0
  STATE[3] = 0xa54ff53a | 0
  STATE[4] = 0x510e527f | 0
  STATE[5] = 0x9b05688c | 0
  STATE[6] = 0x1f83d9ab | 0
  STATE[7] = 0x5be0cd19 | 0

  const len = bytes.length
  const rem = len & 63
  const fullEnd = len - rem

  for (let offset = 0; offset < fullEnd; offset += 64) {
    compressBlock(bytes, offset)
  }

  for (let i = 0; i < rem; i++) {
    PAD[i] = bytes[fullEnd + i] as number
  }
  PAD[rem] = 0x80
  const padLen = rem < 56 ? 64 : 128
  PAD.fill(0, rem + 1, padLen - 8)

  const bitLenHi = Math.floor(len / 0x2000_0000) | 0
  const bitLenLo = (len << 3) | 0
  PAD[padLen - 8] = bitLenHi >>> 24
  PAD[padLen - 7] = (bitLenHi >>> 16) & 0xff
  PAD[padLen - 6] = (bitLenHi >>> 8) & 0xff
  PAD[padLen - 5] = bitLenHi & 0xff
  PAD[padLen - 4] = bitLenLo >>> 24
  PAD[padLen - 3] = (bitLenLo >>> 16) & 0xff
  PAD[padLen - 2] = (bitLenLo >>> 8) & 0xff
  PAD[padLen - 1] = bitLenLo & 0xff

  compressBlock(PAD, 0)
  if (padLen === 128) {
    compressBlock(PAD, 64)
  }

  const out = new Uint8Array(32)
  for (let i = 0; i < 8; i++) {
    const v = STATE[i] as number
    const o = i << 2
    out[o] = v >>> 24
    out[o + 1] = (v >>> 16) & 0xff
    out[o + 2] = (v >>> 8) & 0xff
    out[o + 3] = v & 0xff
  }
  return out
}
