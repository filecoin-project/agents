/**
 * Byte, hex, base64url, time, scalar, and Web Stream helpers shared across
 * modules. Uses `iso-base/rfc4648` for native-accelerated base64url and hex
 * codecs. Runtime-neutral: Web Streams and WebCrypto only.
 *
 * @module
 */

import { base64url, hex as hexCodec } from 'iso-base/rfc4648'

/** Unpadded base64url characters. */
export const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Order `n` of the secp256k1 curve (SEC 2 v2, §2.4.1). */
const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/** Exact pattern for a 32-byte `0x`-prefixed hex scalar. */
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/

/**
 * Unpadded base64url of `bytes`, as Grants, share links, and Access keys
 * write them.
 *
 * @param bytes - The bytes to encode.
 * @see https://www.rfc-editor.org/rfc/rfc4648#section-5
 */
export function toBase64url(bytes: Uint8Array): string {
  return base64url.encode(bytes)
}

/**
 * The bytes of canonical unpadded base64url text, or undefined when the text
 * is empty, holds any other character, has a length no encoding gives
 * (`4k + 1`), or carries non-zero unused trailing bits.
 *
 * @param text - Unpadded base64url.
 * @see https://www.rfc-editor.org/rfc/rfc4648#section-5
 */
export function fromBase64url(text: string): Uint8Array | undefined {
  if (text.length === 0) return undefined
  try {
    return base64url.decode(text)
  } catch {
    return undefined
  }
}

/**
 * Whether `key` is a valid secp256k1 private key: `0x` and 64 hex digits
 * representing an integer in `[1, n - 1]`. Pure `BigInt` check with no crypto
 * dependencies.
 *
 * @param key - The candidate private key string.
 * @see https://www.secg.org/sec2-v2.pdf
 */
export function isValidPrivateKey(key: string): key is `0x${string}` {
  if (!HEX_KEY.test(key)) return false
  const scalar = BigInt(key)
  return scalar >= 1n && scalar < SECP256K1_ORDER
}

/**
 * Encode `bytes` as lowercase `0x`-prefixed hex.
 *
 * @param bytes - Bytes to encode.
 */
export function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return `0x${hexCodec.encode(bytes)}`
}

/**
 * Decode an even-length `0x`-prefixed hex string into bytes.
 *
 * @param hex - A validated `0x`-prefixed hex string of even length.
 */
export function hexToBytes(hex: `0x${string}`): Uint8Array {
  return hexCodec.decode(hex.slice(2))
}

/**
 * Whether two Ethereum addresses are equal, ignoring case.
 *
 * @param a - An address.
 * @param b - Another address.
 */
export const sameAddress = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase()

/**
 * An expiry for a message: an ISO date, or Unix seconds past the last date a
 * JavaScript `Date` holds.
 *
 * @param seconds - Unix seconds.
 */
export function expiryText(seconds: number): string {
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime())
    ? `Unix second ${seconds}`
    : date.toISOString()
}

/** A byte source this package reads: a Web stream, any async or sync iterable of chunks, or the bytes themselves. */
export type ByteSource =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>
  | Uint8Array

/**
 * `source` as an async iterable. A `ReadableStream` is read through its reader,
 * because not every browser makes streams async iterable.
 *
 * @param source - The bytes to read.
 */
export async function* iterate(source: ByteSource): AsyncGenerator<Uint8Array> {
  // A Uint8Array is an iterable of numbers, not of chunks: it is one chunk.
  if (source instanceof Uint8Array) {
    yield source
    return
  }
  if (!(source instanceof ReadableStream)) {
    yield* source
    return
  }
  const reader = source.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * `source` as a `ReadableStream` that pulls one chunk per read, so nothing
 * runs ahead of the consumer.
 *
 * @param source - The bytes to stream.
 */
export function toStream(source: ByteSource): ReadableStream<Uint8Array> {
  if (source instanceof ReadableStream) return source
  const iterator = iterate(source)
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await iterator.next()
        if (done === true) controller.close()
        else controller.enqueue(value)
      },
      async cancel(reason) {
        await iterator.return(reason)
      },
    },
    { highWaterMark: 0 }
  )
}
