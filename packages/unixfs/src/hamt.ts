/**
 * UnixFS HAMT directory sharding helpers.
 *
 * Implements the exact Murmur3-x64-64 bit consumption, infinite re-hashing on
 * deep collisions, and big-endian bitfield encoding used by IPFS UnixFS HAMT
 * directories (`go-unixfsnode` / `boxo` and `ipfs-unixfs-importer`).
 *
 * @see https://specs.ipfs.tech/unixfs/#hamt-structure-and-parameters
 * @module
 */

import { UnixFSError } from './errors.ts'
import { murmur3X6464 } from './murmur3.ts'
import { encodeUtf8 } from './wire.ts'

export { murmur3X6464, murmur3X64128 } from './murmur3.ts'

const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).toUpperCase().padStart(2, '0')
)

/** Maximum HAMT fanout allowed by the UnixFS specification (`2^10 = 1024`). */
export const MAX_HAMT_FANOUT = 1024

/**
 * Minimum UnixFS HAMT fanout bit width for writing new shards (`2^3 = 8`, the
 * smallest power-of-two multiple of 8 required by the UnixFS spec). Low-level
 * HAMT helpers and readers ({@link HamtBucket}, {@link hamtPrefix},
 * {@link hamtSlotFromHash}) accept any power-of-two fanout in `[2, 1024]` so
 * gateways can read existing shards with fanout 2 or 4.
 */
export const MIN_HAMT_FANOUT_BITS = 3

/** Maximum UnixFS HAMT fanout bit width (`2^10 = 1024`). */
export const MAX_HAMT_FANOUT_BITS = 10

/** Maximum recursive shard split depth allowed in {@link HamtBucket}. */
export const MAX_HAMT_DEPTH = 64

/**
 * Validate that a HAMT bucket fanout is a power of two in `[2, MAX_HAMT_FANOUT]`.
 *
 * @internal
 */
export function validateFanout(fanout: number): void {
  if (
    !Number.isInteger(fanout) ||
    fanout < 2 ||
    fanout > MAX_HAMT_FANOUT ||
    (fanout & (fanout - 1)) !== 0
  ) {
    throw new UnixFSError(
      'invalid-hamt',
      `HAMT fanout must be a power of two in [2, ${MAX_HAMT_FANOUT}], got ${fanout}`
    )
  }
}

/**
 * Number of uppercase hex digits in a HAMT link name's slot prefix for
 * `fanout`.
 *
 * @param fanout - Power-of-two bucket fanout in `[2, 1024]` (for example `256` -> `2`).
 */
export function hamtPrefixLength(fanout: number): number {
  validateFanout(fanout)
  return (fanout - 1).toString(16).length
}

/**
 * Format a HAMT bucket `slot` as an uppercase zero-padded hex prefix for
 * `fanout`.
 *
 * @param slot - Slot index in `[0, fanout - 1]`.
 * @param fanout - Power-of-two bucket fanout.
 */
export function hamtPrefix(slot: number, fanout: number): string {
  if (fanout === 256 && slot >= 0 && slot < 256 && (slot | 0) === slot) {
    return HEX_BYTE[slot] as string
  }
  return slot.toString(16).toUpperCase().padStart(hamtPrefixLength(fanout), '0')
}

/**
 * Compute the 64-bit hash block at `round` for a HAMT key.
 *
 * Round 0 hashes `keyBytes`; round `n > 0` hashes `keyBytes || [n]` to extend
 * the hash stream past 64 bits on deep collisions, matching `hamt-sharding`.
 */
function hamtHashRound(keyBytes: Uint8Array, round: number): Uint8Array {
  if (round === 0) return murmur3X6464(keyBytes)
  const extended = new Uint8Array(keyBytes.length + 1)
  extended.set(keyBytes)
  extended[keyBytes.length] = round & 0xff
  return murmur3X6464(extended)
}

/**
 * Compute the HAMT bucket slot for `key` at `level` (0-based) for `fanout`.
 *
 * Reads `log2(fanout)` bits starting at `level * log2(fanout)`, most
 * significant bit first, extending past 64 bits if needed.
 *
 * @param key - Entry name string or UTF-8 bytes.
 * @param level - Zero-based shard depth.
 * @param fanout - Power-of-two bucket fanout (defaults to `256`).
 */
export function hamtSlotForKey(
  key: string | Uint8Array,
  level: number,
  fanout = 256
): number {
  validateFanout(fanout)
  if (!Number.isInteger(level) || level < 0) {
    throw new UnixFSError(
      'invalid-hamt',
      `HAMT level must be a non-negative integer, got ${level}`
    )
  }
  const bits = Math.log2(fanout)
  const keyBytes = typeof key === 'string' ? encodeUtf8(key) : key
  return readHashBits(keyBytes, level * bits, bits)
}

/**
 * Read `bits` bits starting at `bitOffset` (MSB-first) from the infinite
 * Murmur3-x64-64 hash stream of `keyBytes`.
 */
function readHashBits(
  keyBytes: Uint8Array,
  bitOffset: number,
  bits: number,
  cache?: Uint8Array[]
): number {
  if (bits === 8 && (bitOffset & 7) === 0) {
    const round = bitOffset >>> 6
    let hash = cache?.[round]
    if (hash === undefined) {
      hash = hamtHashRound(keyBytes, round)
      if (cache !== undefined) cache[round] = hash
    }
    return hash[(bitOffset & 63) >>> 3] as number
  }
  let value = 0
  let lastRound = -1
  let lastHash: Uint8Array | undefined
  for (let i = 0; i < bits; i++) {
    const pos = bitOffset + i
    const round = pos >>> 6
    const bitInRound = pos & 63
    let hash: Uint8Array
    if (round === lastRound && lastHash !== undefined) {
      hash = lastHash
    } else {
      const cached = cache?.[round]
      if (cached === undefined) {
        hash = hamtHashRound(keyBytes, round)
        if (cache !== undefined) cache[round] = hash
      } else {
        hash = cached
      }
      lastRound = round
      lastHash = hash
    }
    const bit =
      ((hash[bitInRound >>> 3] as number) >>> (7 - (bitInRound & 7))) & 1
    value = value * 2 + bit
  }
  return value
}

/**
 * Compute the HAMT slot at `level` from a precomputed 8-byte
 * `murmur3-x64-64` hash (valid while `(level + 1) * log2(fanout) <= 64`).
 *
 * @param hash - 8-byte Murmur3-x64-64 digest.
 * @param level - Zero-based shard depth.
 * @param fanout - Power-of-two bucket fanout.
 * @throws {UnixFSError} `invalid-hamt` when `level` is invalid or exceeds the 64 bits in `hash`.
 */
export function hamtSlotFromHash(
  hash: Uint8Array,
  level: number,
  fanout: number
): number {
  validateFanout(fanout)
  if (!Number.isInteger(level) || level < 0) {
    throw new UnixFSError(
      'invalid-hamt',
      `HAMT level must be a non-negative integer, got ${level}`
    )
  }
  if (fanout === 256) {
    if (level >= hash.length) {
      throw new UnixFSError(
        'invalid-hamt',
        'HAMT directory depth exceeds 64 hash bits'
      )
    }
    return hash[level] as number
  }
  const bits = Math.log2(fanout)
  const start = level * bits
  if (start + bits > hash.length * 8) {
    throw new UnixFSError(
      'invalid-hamt',
      'HAMT directory depth exceeds 64 hash bits'
    )
  }
  let value = 0
  for (let bit = start; bit < start + bits; bit++) {
    value = value * 2 + (((hash[bit >>> 3] as number) >>> (7 - (bit & 7))) & 1)
  }
  return value
}

/**
 * Encode the occupied slot indices of a HAMT shard into the UnixFS big-endian
 * bitfield stored in `Data.Data`.
 *
 * Returns an empty `Uint8Array` when no slots are occupied, and omits leading
 * zero bytes otherwise, matching `go-unixfsnode` and `ipfs-unixfs-importer`.
 *
 * @param slots - Occupied slot indices in `[0, MAX_HAMT_FANOUT - 1]`.
 * @throws {UnixFSError} `invalid-hamt` if any slot is outside `[0, MAX_HAMT_FANOUT - 1]`.
 */
export function encodeHamtBitfield(slots: Iterable<number>): Uint8Array {
  let maxSlot = -1
  const list: number[] = []
  for (const slot of slots) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_HAMT_FANOUT) {
      throw new UnixFSError(
        'invalid-hamt',
        `HAMT slot must be an integer in [0, ${MAX_HAMT_FANOUT - 1}], got ${slot}`
      )
    }
    list.push(slot)
    if (slot > maxSlot) maxSlot = slot
  }
  if (maxSlot < 0) return new Uint8Array(0)
  const len = (maxSlot >>> 3) + 1
  const out = new Uint8Array(len)
  for (const slot of list) {
    out[len - 1 - (slot >>> 3)] =
      (out[len - 1 - (slot >>> 3)] as number) | (1 << (slot & 7))
  }
  return out
}

/** A leaf entry stored inside a {@link HamtBucket}. */
export interface HamtLeaf<T> {
  readonly kind: 'leaf'
  readonly key: string
  readonly keyBytes: Uint8Array
  readonly hashCache: Uint8Array[]
  value: T
}

/** A child slot of a {@link HamtBucket}: either a leaf or a nested sub-bucket. */
export type HamtChild<T> = HamtLeaf<T> | HamtBucket<T>

/**
 * In-memory HAMT bucket tree used to build UnixFS HAMT-sharded directories.
 *
 * Colliding entries at the same slot automatically split into a nested
 * {@link HamtBucket} consuming the next `bits` bits of each key's hash stream.
 */
export class HamtBucket<T> {
  /** Discriminator distinguishing nested buckets from {@link HamtLeaf}. */
  readonly kind = 'bucket' as const
  /** Bits consumed per shard level (`fanout = 2^bits`, default `8` -> `256`). */
  readonly bits: number
  /** Starting bit offset into each key's hash stream for this level. */
  readonly bitOffset: number
  /** Current nesting depth of this bucket (`0` at the root). */
  readonly depth: number
  readonly #slots = new Map<number, HamtChild<T>>()

  /**
   * Create a new HAMT bucket.
   *
   * @param bits - Bits consumed per level in `[1, 10]` (defaults to `8`, giving fanout 256).
   * @param bitOffset - Starting bit offset for this bucket (defaults to `0`).
   * @param depth - Nesting depth of this bucket (defaults to `0`).
   */
  constructor(bits = 8, bitOffset = 0, depth = 0) {
    if (!Number.isInteger(bits) || bits < 1 || bits > MAX_HAMT_FANOUT_BITS) {
      throw new UnixFSError(
        'invalid-hamt',
        `HAMT fanout bits must be an integer in [1, ${MAX_HAMT_FANOUT_BITS}], got ${bits}`
      )
    }
    this.bits = bits
    this.bitOffset = bitOffset
    this.depth = depth
  }

  /** Number of slots in this bucket (`2^bits`). */
  get fanout(): number {
    return 1 << this.bits
  }

  /** Insert or update `key` with `value`. */
  put(key: string, value: T): void {
    const keyBytes = encodeUtf8(key)
    const leaf: HamtLeaf<T> = {
      kind: 'leaf',
      key,
      keyBytes,
      hashCache: [],
      value,
    }
    this.#insertLeaf(leaf)
  }

  /** Yield `[slot, child]` pairs in ascending slot order (`0..fanout-1`). */
  *entries(): Generator<[slot: number, child: HamtChild<T>]> {
    const ordered = [...this.#slots.keys()].sort((a, b) => a - b)
    for (const slot of ordered) {
      yield [slot, this.#slots.get(slot) as HamtChild<T>]
    }
  }

  /** Occupied slot indices in this bucket. */
  occupiedSlots(): number[] {
    return [...this.#slots.keys()]
  }

  #insertLeaf(leaf: HamtLeaf<T>): void {
    const slot = readHashBits(
      leaf.keyBytes,
      this.bitOffset,
      this.bits,
      leaf.hashCache
    )
    const existing = this.#slots.get(slot)
    if (existing === undefined) {
      this.#slots.set(slot, leaf)
      return
    }
    if (existing.kind === 'bucket') {
      existing.#insertLeaf(leaf)
      return
    }
    if (existing.key === leaf.key) {
      existing.value = leaf.value
      return
    }
    if (this.depth >= MAX_HAMT_DEPTH) {
      throw new UnixFSError(
        'invalid-hamt',
        `HAMT directory exceeded maximum depth of ${MAX_HAMT_DEPTH}`
      )
    }
    const sub = new HamtBucket<T>(
      this.bits,
      this.bitOffset + this.bits,
      this.depth + 1
    )
    this.#slots.set(slot, sub)
    sub.#insertLeaf(existing)
    sub.#insertLeaf(leaf)
  }
}
