/**
 * MurmurHash3 x64-128 and x64-64 hashing backed by `iso-hash/murmur3`.
 *
 * Digests are returned in big-endian `h1 || h2` byte order, matching
 * `@multiformats/murmur3` and Go's `spaolacci/murmur3`.
 *
 * @see https://github.com/aappleby/smhasher/blob/master/src/MurmurHash3.cpp
 * @module
 */

import { murmur3X6464Be, murmur3X64128Be } from 'iso-hash/murmur3'

/**
 * Compute the 128-bit MurmurHash3 x64 digest of `key`, returned as 16 bytes
 * in big-endian `h1 || h2` order (matching `@multiformats/murmur3` and Go's
 * `spaolacci/murmur3`).
 *
 * @param key - Input bytes to hash.
 * @param seed - Optional 32-bit unsigned seed (defaults to `0`).
 */
export function murmur3X64128(key: Uint8Array, seed = 0): Uint8Array {
  return murmur3X64128Be(key, seed)
}

/**
 * Compute the 64-bit Murmur3-x64-64 hash used by UnixFS HAMT directories
 * (the first 8 bytes of {@link murmur3X64128}).
 *
 * @param key - Input bytes to hash.
 */
export function murmur3X6464(key: Uint8Array): Uint8Array {
  return murmur3X6464Be(key)
}
