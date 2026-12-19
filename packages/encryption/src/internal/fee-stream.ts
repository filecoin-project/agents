/**
 * Concurrent chunked AES-256-GCM streaming for FRC-0120 FEE scheme 2
 * envelopes (`alg = -65793`).
 *
 * Uses `filecoin-encryption-envelope` for canonical COSE header encoding,
 * decoding, and length validation, while pipelining independent 256 KiB
 * AES-256-GCM chunks concurrently across WebCrypto worker threads instead of
 * lock-step single-chunk serial execution.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0120.md
 * @module
 */

import * as fee from 'filecoin-encryption-envelope'
import { type ByteSource, iterate } from './bytes.ts'
import {
  CAR_CONTENT_TYPE,
  CHUNK_SIZE,
  FEE_MAX_ENCODED_OBJECT_SIZE,
  FEE_TAG_SIZE,
  NOT_ENCRYPTED,
} from './constants.ts'
import { toDecryptError } from './decrypt-error.ts'
import { DecryptError } from './error-classes.ts'

/** Number of 256 KiB AES-256-GCM chunks processed in flight concurrently. */
const CRYPTO_CONCURRENCY = 8

/** COSE_Encrypt0 CBOR tag (RFC 9052 §5.1). */
const TAG_ENCRYPT0 = 16

/** FEE scheme 2 chunked AES-256-GCM algorithm ID (FRC-0120). */
const ALG_CHUNKED_AES_256_GCM = -65793

/** Base nonce byte length for scheme 2 (7 bytes). */
const BASE_NONCE_SIZE = 7

/** AES-256-GCM IV length (12 bytes: 7-byte base nonce + 4-byte index + 1-byte last flag). */
const NONCE_SIZE = 12

/** Maximum CBOR nesting depth permitted by FEE's envelope scanner. */
const MAX_CBOR_DEPTH = 8

/** ASCII bytes of `"Encrypt0"` prefixed with CBOR text header `0x68`. */
const CBOR_CONTEXT_ENCRYPT0 = new Uint8Array([
  0x68, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74, 0x30,
])

/** ASCII bytes of `"Encrypt"` prefixed with CBOR text header `0x67`. */
const CBOR_CONTEXT_ENCRYPT = new Uint8Array([
  0x67, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74,
])

/**
 * Encode the deterministic COSE `Enc_structure` AAD (`[context, protectedBytes, h'']`)
 * matching RFC 9052 §5.3 and `filecoin-encryption-envelope`.
 *
 * @param tag - COSE envelope tag (`16` for `COSE_Encrypt0`, `96` for `COSE_Encrypt`).
 * @param protectedBytes - Exact CBOR bytes of the protected header.
 */
function encodeEncStructure(
  tag: number,
  protectedBytes: Uint8Array
): Uint8Array<ArrayBuffer> {
  const ctx =
    tag === TAG_ENCRYPT0 ? CBOR_CONTEXT_ENCRYPT0 : CBOR_CONTEXT_ENCRYPT
  const len = protectedBytes.length
  const headLen = len < 24 ? 1 : len < 0x100 ? 2 : len < 0x10000 ? 3 : 5
  const out = new Uint8Array(1 + ctx.length + headLen + len + 1)
  let pos = 0
  out[pos++] = 0x83 // array(3)
  out.set(ctx, pos)
  pos += ctx.length
  if (len < 24) {
    out[pos++] = 0x40 | len
  } else if (len < 0x100) {
    out[pos++] = 0x58
    out[pos++] = len
  } else if (len < 0x10000) {
    out[pos++] = 0x59
    out[pos++] = len >>> 8
    out[pos++] = len & 0xff
  } else {
    out[pos++] = 0x5a
    out[pos++] = (len >>> 24) & 0xff
    out[pos++] = (len >>> 16) & 0xff
    out[pos++] = (len >>> 8) & 0xff
    out[pos++] = len & 0xff
  }
  out.set(protectedBytes, pos)
  pos += len
  out[pos] = 0x40 // bstr(0) external_aad
  return out
}

/**
 * Derive the 12-byte chunk nonce (`baseNonce || uint32BE(index) || lastFlag`)
 * per FRC-0120 scheme 2.
 */
function makeChunkNonce(
  baseNonce: Uint8Array,
  chunkIndex: number,
  isLast: boolean
): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(NONCE_SIZE)
  nonce.set(baseNonce, 0)
  nonce[7] = (chunkIndex >>> 24) & 0xff
  nonce[8] = (chunkIndex >>> 16) & 0xff
  nonce[9] = (chunkIndex >>> 8) & 0xff
  nonce[10] = chunkIndex & 0xff
  nonce[11] = isLast ? 0x01 : 0x00
  return nonce
}

/** Ensure `bytes` is backed by a plain `ArrayBuffer` for WebCrypto. */
function asArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>
  }
  return new Uint8Array(bytes)
}

/**
 * Acquire an async iterator over `source` synchronously so a locked
 * `ReadableStream` fails immediately before any stream or key work starts.
 */
function openSourceIterator(source: ByteSource): {
  next(): Promise<IteratorResult<Uint8Array>>
  close(reason?: unknown): Promise<void>
} {
  if (source instanceof ReadableStream) {
    const reader = source.getReader()
    let closed = false
    return {
      next: () => reader.read() as Promise<IteratorResult<Uint8Array>>,
      async close(reason?: unknown) {
        if (closed) return
        closed = true
        try {
          await reader.cancel(reason)
        } finally {
          try {
            reader.releaseLock()
          } catch {
            // Already released.
          }
        }
      },
    }
  }
  const iter = iterate(source)
  let closed = false
  return {
    next: () => iter.next(),
    async close() {
      if (closed) return
      closed = true
      await iter.return(undefined).catch(() => undefined)
    },
  }
}

/**
 * Chunk framer pulling fixed-size chunks of `chunkSize` bytes from an async
 * byte source. Tracks total consumed bytes and determines `isLast` cleanly
 * without extra buffering.
 */
class PullChunkFramer {
  readonly #source: {
    next(): Promise<IteratorResult<Uint8Array>>
    close(reason?: unknown): Promise<void>
  }
  readonly #chunkSize: number
  readonly #expectedLength: number | undefined
  readonly #allowZeroByteChunk: boolean
  #buf: Uint8Array | undefined
  #pos = 0
  #eof = false
  #consumed = 0
  #emitted = 0

  constructor(
    source: {
      next(): Promise<IteratorResult<Uint8Array>>
      close(reason?: unknown): Promise<void>
    },
    chunkSize: number,
    expectedLength: number | undefined,
    initialBytes?: Uint8Array,
    allowZeroByteChunk = true
  ) {
    this.#source = source
    this.#chunkSize = chunkSize
    this.#expectedLength = expectedLength
    this.#allowZeroByteChunk = allowZeroByteChunk
    if (initialBytes !== undefined && initialBytes.length > 0) {
      this.#buf = initialBytes
      this.#pos = 0
      this.#consumed = initialBytes.length
    }
  }

  get consumed(): number {
    return this.#consumed
  }

  async #refill(): Promise<boolean> {
    while (this.#buf === undefined || this.#pos >= this.#buf.length) {
      if (this.#eof) return false
      const step = await this.#source.next()
      if (step.done) {
        this.#eof = true
        this.#buf = undefined
        this.#pos = 0
        return false
      }
      const value = step.value
      if (!(value instanceof Uint8Array)) {
        throw new fee.errors.MalformedEnvelopeError(
          'Expected Uint8Array stream chunk'
        )
      }
      if (value.length === 0) continue
      this.#consumed += value.length
      this.#buf = value
      this.#pos = 0
      return true
    }
    return true
  }

  /**
   * Pull the next framed chunk, or `undefined` once the final chunk has been
   * returned.
   */
  async next(): Promise<{ bytes: Uint8Array; isLast: boolean } | undefined> {
    if (
      this.#eof &&
      (this.#buf === undefined || this.#pos >= this.#buf.length)
    ) {
      if (this.#emitted === 0 && this.#allowZeroByteChunk) {
        if (this.#expectedLength !== undefined && this.#expectedLength !== 0) {
          throw new fee.errors.InvalidPlaintextLengthError(
            `Expected ${this.#expectedLength} bytes, got 0`
          )
        }
        this.#emitted = 1
        return { bytes: new Uint8Array(0), isLast: true }
      }
      return undefined
    }

    const expected = this.#expectedLength
    const chunkSize = this.#chunkSize

    // Fill up to `chunkSize` bytes.
    let bytes: Uint8Array
    if (!(await this.#refill())) {
      if (this.#emitted === 0 && this.#allowZeroByteChunk) {
        if (expected !== undefined && expected !== 0) {
          throw new fee.errors.InvalidPlaintextLengthError(
            `Expected ${expected} bytes, got 0`
          )
        }
        this.#emitted = 1
        return { bytes: new Uint8Array(0), isLast: true }
      }
      return undefined
    }

    const firstBuf = this.#buf as Uint8Array
    const firstAvail = firstBuf.length - this.#pos
    if (firstAvail >= chunkSize) {
      // Zero-copy slice directly from buffered chunk when full chunk is present.
      bytes = firstBuf.subarray(this.#pos, this.#pos + chunkSize)
      this.#pos += chunkSize
    } else {
      const assembled = new Uint8Array(chunkSize)
      assembled.set(firstBuf.subarray(this.#pos), 0)
      let filled = firstAvail
      this.#pos = firstBuf.length
      while (filled < chunkSize && (await this.#refill())) {
        const cur = this.#buf as Uint8Array
        const take = Math.min(chunkSize - filled, cur.length - this.#pos)
        assembled.set(cur.subarray(this.#pos, this.#pos + take), filled)
        this.#pos += take
        filled += take
      }
      bytes = filled === chunkSize ? assembled : assembled.subarray(0, filled)
    }

    // Check if there are any more bytes after this chunk to decide `isLast`.
    const hasMore = await this.#refill()
    const isLast = !hasMore
    this.#emitted++

    if (expected !== undefined) {
      if (this.#consumed > expected) {
        throw new fee.errors.InvalidPlaintextLengthError(
          `Expected ${expected} bytes, received more`
        )
      }
      if (isLast && this.#consumed !== expected) {
        throw new fee.errors.InvalidPlaintextLengthError(
          `Expected ${expected} bytes, got ${this.#consumed}`
        )
      }
    }

    return { bytes, isLast }
  }
}

/**
 * Encrypt `plaintext` into an FRC-0120 FEE scheme 2 envelope stream with
 * concurrent WebCrypto AES-256-GCM chunk encryption.
 *
 * Generates the canonical COSE header via `filecoin-encryption-envelope` so
 * header encoding, limits, and validation stay byte-for-byte identical.
 *
 * @param plaintext - Input plaintext bytes or stream.
 * @param options - CEK, exact content length, labels, cleanup hook, and error mapper.
 */
export async function createConcurrentEncryptStream(
  plaintext: ByteSource,
  options: {
    cek: Uint8Array
    contentLength: number
    appMetadata: Parameters<typeof fee.encrypt>[0]['appMetadata']
    onEnd: () => void
    mapError: (error: unknown) => unknown
  }
): Promise<ReadableStream<Uint8Array>> {
  // Validate inputs and obtain the canonical COSE header from FEE itself.
  const probePair = fee.encrypt({
    cek: options.cek,
    contentLength: options.contentLength,
    contentType: CAR_CONTENT_TYPE,
    appMetadata: options.appMetadata,
  })
  // Acquire the plaintext reader synchronously so a locked ReadableStream throws before returning.
  let source: ReturnType<typeof openSourceIterator>
  try {
    source = openSourceIterator(plaintext)
  } catch (error) {
    probePair.readable.cancel().catch(() => undefined)
    probePair.writable.abort().catch(() => undefined)
    throw error
  }

  // Pull only the COSE header chunk from FEE, then cancel it.
  let headerBytes: Uint8Array
  const probeReader = probePair.readable.getReader()
  try {
    const first = await probeReader.read()
    if (first.done || !(first.value instanceof Uint8Array)) {
      throw new fee.errors.MalformedEnvelopeError(
        'FEE did not emit an envelope header'
      )
    }
    headerBytes = first.value
  } finally {
    await probeReader.cancel().catch(() => undefined)
    probeReader.releaseLock()
    await probePair.writable.abort().catch(() => undefined)
  }

  const decoded = fee.cose.decodeEnvelope(headerBytes)
  const chunkSize = decoded.protectedHeader.chunkSize ?? CHUNK_SIZE
  const baseNonce = decoded.protectedHeader.iv
  if (baseNonce.length !== BASE_NONCE_SIZE) {
    throw new fee.errors.MalformedEnvelopeError('Invalid base nonce length')
  }
  const additionalData = encodeEncStructure(
    decoded.tag,
    decoded.protectedHeader.bytes
  )
  const cekKey = await crypto.subtle.importKey(
    'raw',
    asArrayBufferView(options.cek),
    'AES-GCM',
    false,
    ['encrypt']
  )

  const framer = new PullChunkFramer(
    source,
    chunkSize,
    options.contentLength,
    undefined,
    true
  )
  let ended = false
  const finish = (): void => {
    if (ended) return
    ended = true
    options.onEnd()
  }

  let headerSent = false
  let chunkIndex = 0
  let emittedBytes = headerBytes.length
  let sourceExhausted = false
  let fillPromise: Promise<void> | undefined
  let failedError: { value: unknown } | undefined
  const queue: { promise: Promise<Uint8Array>; isLast: boolean }[] = []

  const encryptChunk = async (
    bytes: Uint8Array,
    index: number,
    isLast: boolean
  ): Promise<Uint8Array> => {
    const nonce = makeChunkNonce(baseNonce, index, isLast)
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData, tagLength: 128 },
      cekKey,
      asArrayBufferView(bytes)
    )
    return new Uint8Array(ct)
  }

  const fillQueue = async (): Promise<void> => {
    while (
      !sourceExhausted &&
      failedError === undefined &&
      queue.length < CRYPTO_CONCURRENCY
    ) {
      let frame: { bytes: Uint8Array; isLast: boolean } | undefined
      try {
        frame = await framer.next()
      } catch (error) {
        failedError = { value: error }
        return
      }
      if (frame === undefined) {
        sourceExhausted = true
        return
      }
      emittedBytes += frame.bytes.length + FEE_TAG_SIZE
      if (emittedBytes > FEE_MAX_ENCODED_OBJECT_SIZE) {
        failedError = {
          value: new fee.errors.InvalidCiphertextLengthError(
            'Encrypted object exceeds 64 GiB limit'
          ),
        }
        return
      }
      const promise = encryptChunk(frame.bytes, chunkIndex++, frame.isLast)
      promise.catch(() => undefined)
      queue.push({ promise, isLast: frame.isLast })
      if (frame.isLast) {
        sourceExhausted = true
        return
      }
    }
  }

  const ensureFilling = (): Promise<void> => {
    if (
      fillPromise === undefined &&
      !sourceExhausted &&
      failedError === undefined
    ) {
      fillPromise = fillQueue().finally(() => {
        fillPromise = undefined
      })
    }
    return fillPromise ?? Promise.resolve()
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!headerSent) {
          headerSent = true
          // Kick off reading + encrypting the first batch while caller writes the header.
          ensureFilling().catch(() => undefined)
          controller.enqueue(headerBytes)
          return
        }
        try {
          while (queue.length === 0) {
            if (failedError !== undefined) throw failedError.value
            if (sourceExhausted) {
              finish()
              controller.close()
              return
            }
            await ensureFilling()
          }
          const head = queue.shift() as {
            promise: Promise<Uint8Array>
            isLast: boolean
          }
          // Keep the pipeline topped up while awaiting the head chunk.
          ensureFilling().catch(() => undefined)
          const ciphertext = await head.promise
          if (head.isLast) {
            // Confirm no trailing error from the source before closing.
            if (fillPromise !== undefined) await fillPromise
            if (failedError !== undefined) throw failedError.value
            finish()
            controller.enqueue(ciphertext)
            controller.close()
          } else {
            controller.enqueue(ciphertext)
          }
        } catch (error) {
          finish()
          await source.close(error).catch(() => undefined)
          throw options.mapError(error)
        }
      },
      async cancel(reason) {
        sourceExhausted = true
        finish()
        for (const item of queue) item.promise.catch(() => undefined)
        queue.length = 0
        await source.close(reason).catch(() => undefined)
      },
    },
    { highWaterMark: 0 }
  )
}

/**
 * Scan CBOR item boundaries incrementally to determine the exact end of the
 * leading COSE header without prematurely failing on chunk boundaries.
 */
function scanCborEnd(
  data: Uint8Array,
  state: { cursor: number; stack: number[] }
): number | undefined {
  const maxEnv = fee.constants.MAX_ENVELOPE_SIZE
  for (;;) {
    if (state.stack.length === 0) return state.cursor
    const headStart = state.cursor
    if (headStart >= data.length) return undefined
    const first = data[headStart] as number
    const major = first >>> 5
    const info = first & 0x1f
    let extra = 0
    if (info < 24) extra = 0
    else if (info === 24) extra = 1
    else if (info === 25) extra = 2
    else if (info === 26) extra = 4
    else if (info === 27) extra = 8
    else {
      throw new fee.errors.MalformedEnvelopeError(
        'Malformed CBOR additional info in envelope header'
      )
    }
    const payloadStart = headStart + 1
    if (payloadStart + extra > data.length) return undefined
    let value = info
    if (extra > 0 && extra <= 4) {
      value = 0
      for (let i = 0; i < extra; i++) {
        value = value * 256 + (data[payloadStart + i] as number)
      }
    } else if (extra === 8) {
      let hi = 0
      for (let i = 0; i < 4; i++) {
        hi = hi * 256 + (data[payloadStart + i] as number)
      }
      if (hi !== 0 && major >= 2 && major <= 5) {
        throw new fee.errors.MalformedEnvelopeError(
          'CBOR length exceeds envelope budget'
        )
      }
      value = 0
      for (let i = 4; i < 8; i++) {
        value = value * 256 + (data[payloadStart + i] as number)
      }
    }
    const nextPos = payloadStart + extra
    const remainingBudget = maxEnv - nextPos
    const decAndClose = (): void => {
      const last = state.stack.length - 1
      if (last >= 0) state.stack[last] = (state.stack[last] as number) - 1
      while (
        state.stack.length > 0 &&
        (state.stack[state.stack.length - 1] as number) <= 0
      ) {
        state.stack.pop()
      }
    }
    if (major === 2 || major === 3) {
      if (value > remainingBudget) {
        throw new fee.errors.MalformedEnvelopeError(
          'CBOR string exceeds envelope budget'
        )
      }
      const end = nextPos + value
      if (end > data.length) return undefined
      decAndClose()
      state.cursor = end
      continue
    }
    if (major === 4 || major === 5 || major === 6) {
      const items = major === 6 ? 1 : major === 5 ? value * 2 : value
      if (items > remainingBudget) {
        throw new fee.errors.MalformedEnvelopeError(
          'CBOR container exceeds envelope budget'
        )
      }
      decAndClose()
      if (state.stack.length > MAX_CBOR_DEPTH) {
        throw new fee.errors.MalformedEnvelopeError(
          'CBOR nesting exceeds depth limit'
        )
      }
      state.cursor = nextPos
      state.stack.push(items)
      while (
        state.stack.length > 0 &&
        (state.stack[state.stack.length - 1] as number) <= 0
      ) {
        state.stack.pop()
      }
      continue
    }
    decAndClose()
    state.cursor = nextPos
  }
}

/**
 * Decrypt an FRC-0120 FEE scheme 2 envelope stream with concurrent WebCrypto
 * AES-256-GCM chunk decryption.
 *
 * Chunk 0 is always authenticated before reading ahead so bad keys, tampered
 * headers, and early cancels (such as `readAuthenticatedHeader`) never pull
 * unnecessary bytes. Chunks 1+ run up to 8-way concurrent.
 *
 * @param envelope - Encrypted envelope bytes or stream.
 * @param resolveKey - Key resolver for the envelope's labels.
 * @param signal - Optional abort signal.
 */
export function createConcurrentDecryptStream(
  envelope: ByteSource,
  resolveKey: fee.KeyResolver,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  let source: ReturnType<typeof openSourceIterator>
  try {
    source = openSourceIterator(envelope)
  } catch (error) {
    throw toDecryptError(error)
  }

  let resolvedKey: Uint8Array | undefined
  let resolved = false
  let ended = false
  const resolverAbort = new AbortController()

  const finish = (): void => {
    if (ended) return
    ended = true
    if (!resolverAbort.signal.aborted) {
      resolverAbort.abort(
        signal?.aborted
          ? signal.reason
          : new DecryptError('decrypt-failed', 'The decryption was cancelled')
      )
    }
    resolvedKey?.fill(0)
  }

  const onOuterAbort = (): void => {
    finish()
    source.close(signal?.reason).catch(() => undefined)
  }
  if (signal !== undefined) {
    if (signal.aborted) {
      onOuterAbort()
    } else {
      signal.addEventListener('abort', onOuterAbort, { once: true })
    }
  }
  const cleanupAbort = (): void => {
    signal?.removeEventListener('abort', onOuterAbort)
  }

  const mapDecryptError = (error: unknown): DecryptError =>
    !resolved &&
    error instanceof fee.errors.InvalidCiphertextLengthError &&
    !(error instanceof fee.errors.TruncatedCiphertextError) &&
    !(error instanceof fee.errors.ExcessCiphertextError)
      ? new DecryptError(
          'wrong-key-or-modified',
          'The encrypted upload is larger than the 64 GiB an upload can be'
        )
      : toDecryptError(error)

  interface DecryptState {
    cekKey: CryptoKey
    additionalData: Uint8Array<ArrayBuffer>
    baseNonce: Uint8Array
    chunkSize: number
    encryptedChunkSize: number
    expectedCiphertext: number | undefined
    headerLength: number
    // Remaining bytes from the first chunk after the COSE header.
    buf: Uint8Array
    pos: number
    eof: boolean
    receivedCiphertext: number
    chunkIndex: number
    chunk0Done: boolean
    sourceExhausted: boolean
    failedError: { value: unknown } | undefined
    fillPromise: Promise<void> | undefined
    queue: { promise: Promise<Uint8Array>; isLast: boolean }[]
  }

  let state: DecryptState | undefined

  const init = async (): Promise<DecryptState> => {
    if (signal?.aborted) throw signal.reason
    const maxEnv = fee.constants.MAX_ENVELOPE_SIZE
    let headerBuf = new Uint8Array(1024)
    let filled = 0
    const scanState = { cursor: 0, stack: [1] }
    let headerLen: number | undefined
    let rest: Uint8Array = new Uint8Array(0)

    while (headerLen === undefined) {
      if (signal?.aborted) throw signal.reason
      const step = await source.next()
      if (step.done) {
        throw new fee.errors.MalformedEnvelopeError(
          'Input ended inside the envelope header'
        )
      }
      const chunk = step.value
      if (!(chunk instanceof Uint8Array)) {
        throw new fee.errors.MalformedEnvelopeError('Expected Uint8Array chunk')
      }
      if (chunk.length === 0) continue
      const filledBefore = filled
      const take = Math.min(chunk.length, maxEnv - filledBefore)
      if (filledBefore + take > headerBuf.length) {
        let cap = headerBuf.length
        while (cap < filledBefore + take) cap *= 2
        const grown = new Uint8Array(Math.min(cap, maxEnv))
        grown.set(headerBuf.subarray(0, filledBefore))
        headerBuf = grown
      }
      headerBuf.set(chunk.subarray(0, take), filledBefore)
      const end = scanCborEnd(
        headerBuf.subarray(0, filledBefore + take),
        scanState
      )
      if (end === undefined) {
        filled = filledBefore + take
        if (filled >= maxEnv) {
          throw new fee.errors.MalformedEnvelopeError(
            'Envelope header exceeds maximum size'
          )
        }
        continue
      }
      headerLen = end
      const consumed = end - filledBefore
      rest = chunk.subarray(consumed)
    }

    const headerBytes = headerBuf.subarray(0, headerLen)
    const decoded = fee.cose.decodeEnvelope(headerBytes)
    if (decoded.protectedHeader.alg !== ALG_CHUNKED_AES_256_GCM) {
      throw new fee.errors.UnsupportedSchemeError(
        `Unsupported algorithm ${decoded.protectedHeader.alg}`
      )
    }
    const chunkSize = decoded.protectedHeader.chunkSize
    if (chunkSize === undefined) {
      throw new fee.errors.MalformedEnvelopeError('Missing chunk_size')
    }
    const plaintextLength = decoded.protectedHeader.plaintextLength
    let expectedCiphertext: number | undefined
    if (plaintextLength !== undefined) {
      expectedCiphertext = fee.ciphertextLengthForPlaintext(
        plaintextLength,
        chunkSize
      )
      if (headerLen + expectedCiphertext > FEE_MAX_ENCODED_OBJECT_SIZE) {
        throw new fee.errors.InvalidCiphertextLengthError(
          'Declared length exceeds 64 GiB'
        )
      }
    }

    const info = await fee.parse(headerBytes, signal ? { signal } : undefined)
    if (info.scheme !== 'chunked') {
      throw new fee.errors.UnsupportedSchemeError('Unsupported envelope scheme')
    }

    resolved = true
    if (info.contentType !== CAR_CONTENT_TYPE) {
      throw new DecryptError('not-encrypted', NOT_ENCRYPTED)
    }

    let rawKey: Uint8Array
    try {
      rawKey = await resolveKey(info, resolverAbort.signal)
    } catch (cause) {
      if (resolverAbort.signal.aborted) throw resolverAbort.signal.reason
      throw new fee.errors.KeyResolutionError('Key resolution failed.', {
        cause,
      })
    }
    if (ended || resolverAbort.signal.aborted) {
      if (rawKey instanceof Uint8Array) rawKey.fill(0)
      throw new DecryptError('decrypt-failed', 'The decryption was cancelled')
    }
    if (
      !(rawKey instanceof Uint8Array) ||
      rawKey.length !== fee.constants.KEY_SIZE
    ) {
      if (rawKey instanceof Uint8Array) rawKey.fill(0)
      throw new fee.errors.InvalidKeyError('Invalid AES-256 key length')
    }
    resolvedKey = rawKey

    let cekKey: CryptoKey
    try {
      cekKey = await crypto.subtle.importKey(
        'raw',
        asArrayBufferView(rawKey),
        'AES-GCM',
        false,
        ['decrypt']
      )
    } catch (cause) {
      throw new fee.errors.CryptoOperationError('Failed to import AES key', {
        cause,
      })
    }

    return {
      cekKey,
      additionalData: encodeEncStructure(
        decoded.tag,
        decoded.protectedHeader.bytes
      ),
      baseNonce: new Uint8Array(decoded.protectedHeader.iv),
      chunkSize,
      encryptedChunkSize: chunkSize + FEE_TAG_SIZE,
      expectedCiphertext,
      headerLength: headerLen,
      buf: rest,
      pos: 0,
      eof: false,
      receivedCiphertext: rest.length,
      chunkIndex: 0,
      chunk0Done: false,
      sourceExhausted: false,
      failedError: undefined,
      fillPromise: undefined,
      queue: [],
    }
  }

  const refillCiphertext = async (st: DecryptState): Promise<boolean> => {
    while (st.pos >= st.buf.length) {
      if (st.eof) return false
      if (signal?.aborted) throw signal.reason
      const step = await source.next()
      if (step.done) {
        st.eof = true
        st.buf = new Uint8Array(0)
        st.pos = 0
        return false
      }
      const val = step.value
      if (!(val instanceof Uint8Array)) {
        throw new fee.errors.MalformedEnvelopeError('Expected Uint8Array chunk')
      }
      if (val.length === 0) continue
      st.receivedCiphertext += val.length
      if (
        st.expectedCiphertext !== undefined &&
        st.receivedCiphertext > st.expectedCiphertext
      ) {
        throw new fee.errors.ExcessCiphertextError(
          'Ciphertext exceeds declared length'
        )
      }
      if (
        st.headerLength + st.receivedCiphertext >
        FEE_MAX_ENCODED_OBJECT_SIZE
      ) {
        throw new fee.errors.InvalidCiphertextLengthError(
          'Ciphertext exceeds 64 GiB limit'
        )
      }
      st.buf = val
      st.pos = 0
      return true
    }
    return true
  }

  const pullCiphertextChunk = async (
    st: DecryptState
  ): Promise<{ bytes: Uint8Array; isLast: boolean } | undefined> => {
    if (st.sourceExhausted) return undefined
    const targetLen = st.encryptedChunkSize

    if (!(await refillCiphertext(st))) {
      // No bytes arrived for this chunk.
      if (st.chunkIndex === 0) {
        throw new fee.errors.TruncatedCiphertextError(
          'Envelope has no ciphertext'
        )
      }
      st.sourceExhausted = true
      return undefined
    }

    let bytes: Uint8Array
    const avail = st.buf.length - st.pos
    if (avail >= targetLen) {
      bytes = st.buf.subarray(st.pos, st.pos + targetLen)
      st.pos += targetLen
    } else {
      const assembled = new Uint8Array(targetLen)
      assembled.set(st.buf.subarray(st.pos), 0)
      let filled = avail
      st.pos = st.buf.length
      while (filled < targetLen && (await refillCiphertext(st))) {
        const take = Math.min(targetLen - filled, st.buf.length - st.pos)
        assembled.set(st.buf.subarray(st.pos, st.pos + take), filled)
        st.pos += take
        filled += take
      }
      bytes = filled === targetLen ? assembled : assembled.subarray(0, filled)
    }

    // Check if this is the final chunk.
    let isLast = false
    if (bytes.length < targetLen) {
      isLast = true
    } else if (st.expectedCiphertext === undefined) {
      // No declared plaintext_length: peek whether any more bytes exist.
      const hasMore = await refillCiphertext(st)
      isLast = !hasMore
    } else {
      const totalUsed = st.chunkIndex * targetLen + bytes.length
      if (totalUsed === st.expectedCiphertext) {
        // Confirm no surplus bytes follow the declared ciphertext end.
        if (await refillCiphertext(st)) {
          throw new fee.errors.ExcessCiphertextError(
            'Ciphertext exceeds declared length'
          )
        }
        isLast = true
      } else if (totalUsed > st.expectedCiphertext) {
        throw new fee.errors.ExcessCiphertextError(
          'Ciphertext exceeds declared length'
        )
      }
    }

    if (isLast) {
      if (
        st.expectedCiphertext !== undefined &&
        st.receivedCiphertext < st.expectedCiphertext
      ) {
        throw new fee.errors.TruncatedCiphertextError(
          'Ciphertext is shorter than declared'
        )
      }
      if (bytes.length < FEE_TAG_SIZE) {
        throw new fee.errors.InvalidCiphertextLengthError(
          'Final chunk is shorter than authentication tag'
        )
      }
      st.sourceExhausted = true
    }

    return { bytes, isLast }
  }

  const decryptChunk = async (
    st: DecryptState,
    bytes: Uint8Array,
    index: number,
    isLast: boolean
  ): Promise<Uint8Array> => {
    const nonce = makeChunkNonce(st.baseNonce, index, isLast)
    try {
      const pt = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData: st.additionalData,
          tagLength: 128,
        },
        st.cekKey,
        asArrayBufferView(bytes)
      )
      return new Uint8Array(pt)
    } catch (cause) {
      if (
        cause !== null &&
        typeof cause === 'object' &&
        'name' in cause &&
        cause.name === 'OperationError'
      ) {
        throw new fee.errors.AuthenticationError(
          'AES-256-GCM authentication failed',
          { cause }
        )
      }
      throw new fee.errors.CryptoOperationError(
        'AES-256-GCM decryption failed',
        { cause }
      )
    }
  }

  const fillDecryptQueue = async (
    st: DecryptState,
    limit: number
  ): Promise<void> => {
    while (
      !st.sourceExhausted &&
      st.failedError === undefined &&
      st.queue.length < limit
    ) {
      let frame: { bytes: Uint8Array; isLast: boolean } | undefined
      try {
        frame = await pullCiphertextChunk(st)
      } catch (error) {
        st.failedError = { value: error }
        return
      }
      if (frame === undefined) {
        st.sourceExhausted = true
        return
      }
      const promise = decryptChunk(
        st,
        frame.bytes,
        st.chunkIndex++,
        frame.isLast
      )
      promise.catch(() => undefined)
      st.queue.push({ promise, isLast: frame.isLast })
      if (frame.isLast) {
        st.sourceExhausted = true
        return
      }
    }
  }

  const ensureDecryptFilling = (
    st: DecryptState,
    limit: number
  ): Promise<void> => {
    if (
      st.fillPromise === undefined &&
      !st.sourceExhausted &&
      st.failedError === undefined
    ) {
      st.fillPromise = fillDecryptQueue(st, limit).finally(() => {
        st.fillPromise = undefined
      })
    }
    return st.fillPromise ?? Promise.resolve()
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (signal?.aborted) throw signal.reason
          if (state === undefined) {
            state = await init()
          }
          const st = state
          for (;;) {
            // Authenticate chunk 0 alone before prefetching chunks 1+.
            const limit = st.chunk0Done ? CRYPTO_CONCURRENCY : 1
            while (st.queue.length === 0) {
              if (st.failedError !== undefined) throw st.failedError.value
              if (st.sourceExhausted) {
                finish()
                cleanupAbort()
                controller.close()
                return
              }
              await ensureDecryptFilling(st, limit)
            }
            const head = st.queue.shift() as {
              promise: Promise<Uint8Array>
              isLast: boolean
            }
            if (st.chunk0Done && !head.isLast) {
              ensureDecryptFilling(st, CRYPTO_CONCURRENCY).catch(
                () => undefined
              )
            }
            const plaintext = await head.promise
            if (signal?.aborted) throw signal.reason
            if (!st.chunk0Done) {
              st.chunk0Done = true
            }
            if (head.isLast) {
              if (st.fillPromise !== undefined) await st.fillPromise
              if (st.failedError !== undefined) throw st.failedError.value
              finish()
              cleanupAbort()
              if (plaintext.length > 0) controller.enqueue(plaintext)
              controller.close()
              return
            }
            if (plaintext.length > 0) {
              controller.enqueue(plaintext)
              return
            }
          }
        } catch (error) {
          finish()
          cleanupAbort()
          await source.close(error).catch(() => undefined)
          throw mapDecryptError(error)
        }
      },
      async cancel(reason) {
        finish()
        cleanupAbort()
        if (state !== undefined) {
          state.sourceExhausted = true
          for (const item of state.queue) item.promise.catch(() => undefined)
          state.queue.length = 0
        }
        await source.close(reason).catch(() => undefined)
      },
    },
    { highWaterMark: 0 }
  )
}
