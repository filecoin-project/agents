/**
 * Zero-dependency byte, hex, base64url, time, scalar, and Web Stream helpers
 * shared across modules. Runtime-neutral: Web Streams and WebCrypto only.
 *
 * @module
 */

/** Unpadded base64url characters. */
export const BASE64URL = /^[A-Za-z0-9_-]+$/

/** RFC 4648 §5 base64url alphabet. */
const B64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** Reverse lookup table from ASCII code point to 6-bit base64url value, or -1. */
const B64_DECODE = /* @__PURE__ */ (() => {
  const table = new Int8Array(128).fill(-1)
  for (let i = 0; i < B64_ALPHABET.length; i++) {
    table[B64_ALPHABET.charCodeAt(i)] = i
  }
  return table
})()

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
  const len = bytes.length
  let out = ''
  let i = 0
  for (; i + 2 < len; i += 3) {
    const a = bytes[i] as number
    const b = bytes[i + 1] as number
    const c = bytes[i + 2] as number
    out +=
      B64_ALPHABET[a >> 2] +
      B64_ALPHABET[((a & 3) << 4) | (b >> 4)] +
      B64_ALPHABET[((b & 15) << 2) | (c >> 6)] +
      B64_ALPHABET[c & 63]
  }
  if (i < len) {
    const a = bytes[i] as number
    out += B64_ALPHABET[a >> 2]
    if (i + 1 < len) {
      const b = bytes[i + 1] as number
      out +=
        B64_ALPHABET[((a & 3) << 4) | (b >> 4)] + B64_ALPHABET[(b & 15) << 2]
    } else {
      out += B64_ALPHABET[(a & 3) << 4]
    }
  }
  return out
}

/**
 * The bytes of canonical unpadded base64url text, or undefined when the text
 * holds any other character, has a length no encoding gives (`4k + 1`), or
 * carries non-zero unused trailing bits.
 *
 * @param text - Unpadded base64url.
 * @see https://www.rfc-editor.org/rfc/rfc4648#section-5
 */
export function fromBase64url(text: string): Uint8Array | undefined {
  if (!BASE64URL.test(text)) return undefined
  const rem = text.length & 3
  if (rem === 1) return undefined
  const groups = text.length >>> 2
  const out = new Uint8Array(groups * 3 + (rem === 0 ? 0 : rem - 1))
  let p = 0
  let o = 0
  for (let g = 0; g < groups; g++) {
    const v0 = B64_DECODE[text.charCodeAt(p++)] as number
    const v1 = B64_DECODE[text.charCodeAt(p++)] as number
    const v2 = B64_DECODE[text.charCodeAt(p++)] as number
    const v3 = B64_DECODE[text.charCodeAt(p++)] as number
    out[o++] = (v0 << 2) | (v1 >> 4)
    out[o++] = ((v1 & 15) << 4) | (v2 >> 2)
    out[o++] = ((v2 & 3) << 6) | v3
  }
  if (rem === 2) {
    const v0 = B64_DECODE[text.charCodeAt(p++)] as number
    const v1 = B64_DECODE[text.charCodeAt(p)] as number
    if ((v1 & 0x0f) !== 0) return undefined
    out[o] = (v0 << 2) | (v1 >> 4)
  } else if (rem === 3) {
    const v0 = B64_DECODE[text.charCodeAt(p++)] as number
    const v1 = B64_DECODE[text.charCodeAt(p++)] as number
    const v2 = B64_DECODE[text.charCodeAt(p)] as number
    if ((v2 & 0x03) !== 0) return undefined
    out[o++] = (v0 << 2) | (v1 >> 4)
    out[o] = ((v1 & 15) << 4) | (v2 >> 2)
  }
  return out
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
  let hex = '0x'
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0')
  }
  return hex as `0x${string}`
}

/**
 * Decode an even-length `0x`-prefixed hex string into bytes.
 *
 * @param hex - A validated `0x`-prefixed hex string of even length.
 */
export function hexToBytes(hex: `0x${string}`): Uint8Array {
  const len = (hex.length - 2) >>> 1
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16)
  }
  return out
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

/**
 * Pass `readable` through, run `end` exactly once when it closes, errors, or is
 * cancelled, and replace any error with `mapError(error)`. `end` runs as soon
 * as `readable` closes, even before the last chunk is read from the wrapper. Used to wipe a key
 * once the stream that borrows it is done.
 *
 * @param readable - The stream to wrap.
 * @param end - Runs once the stream is done, however it ends.
 * @param mapError - Turns an error into one that is safe to print.
 */
export function guarded(
  readable: ReadableStream<Uint8Array>,
  end: () => void,
  mapError: (error: unknown) => unknown
): ReadableStream<Uint8Array> {
  const reader = readable.getReader()
  let ended = false
  const finish = (): void => {
    if (ended) return
    ended = true
    end()
  }
  // FEE closes its stream with the last chunk: a reader that stops at the last byte never pulls a `done`.
  reader.closed.then(finish, finish)
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>
        try {
          result = await reader.read()
        } catch (error) {
          finish()
          throw mapError(error)
        }
        if (result.done) {
          finish()
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason)
        } finally {
          finish()
        }
      },
    },
    { highWaterMark: 0 }
  )
}

/**
 * `bytes` as WebCrypto takes them: the view itself, or a copy when it is over
 * a `SharedArrayBuffer`, which WebCrypto refuses.
 *
 * @param bytes - The bytes to hash.
 */
export function hashable(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes)
}

/**
 * The SHA-256 digest of `bytes`, with WebCrypto.
 *
 * @param bytes - The bytes to hash.
 */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', hashable(bytes)))
}

/**
 * Whether two byte arrays hold the same bytes.
 *
 * @param a - Bytes.
 * @param b - Other bytes.
 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
