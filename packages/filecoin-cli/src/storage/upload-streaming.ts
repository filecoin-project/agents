import {
  FinalizeUploadError,
  InvalidUploadSizeError,
  LocationHeaderError,
  PostPieceError,
  UploadPieceError,
  UploadRedirectError,
} from '@filoz/synapse-core/errors'
import type * as Piece from '@filoz/synapse-core/piece'
import * as SP from '@filoz/synapse-core/sp'
import {
  isAsyncIterable,
  isReadableStream,
  isUint8Array,
  RETRY_CONSTANTS,
  readableStreamFromAsyncIterable,
  SIZE_CONSTANTS,
} from '@filoz/synapse-core/utils'
import { pieceCidTransformStream } from './commp.ts'

/** HTTP status codes Curio uses when rejecting an upload for size limits. */
const SIZE_REJECTION_STATUSES = new Set([400, 413])

/** Default retry attempts for session creation and finalization POSTs. */
const DEFAULT_POST_RETRIES = 2

/** Options for {@link uploadPieceStreaming}. */
export interface UploadPieceStreamingOptions {
  /** Curio storage provider base URL. */
  serviceURL: string
  /** Piece payload bytes to stream to the provider. */
  data: Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>
  /** Known byte length when available, validated before opening a session. */
  size?: number | undefined
  /** Precomputed PieceCID; when omitted, computed on the fly with native CommP. */
  pieceCid?: Piece.PieceCID | undefined
  /** Aborts the upload session, streaming body, and parking poll. */
  signal?: AbortSignal | undefined
  /** Poll Curio until the uploaded piece is parked and retrievable. */
  waitForParked?: boolean | undefined
  /** Read visibility passed to Curio on upload finalization. */
  read?: 'public' | 'private' | undefined
  /** Number of retries for transient POST failures. */
  retryCount?: number | undefined
  /** Base delay in milliseconds between POST retries. */
  retryDelay?: number | undefined
  /** Optional `fetch` override for tests. */
  fetch?: typeof globalThis.fetch | undefined
}

/** Result returned by {@link uploadPieceStreaming}. */
export interface UploadPieceStreamingResult {
  pieceCid: Piece.PieceCID
  size: number
}

/**
 * Stream a piece to a Curio PDP provider using the 3-step streaming upload
 * protocol (`POST /pdp/piece/uploads` -> `PUT` -> `POST` finalize), computing
 * CommP on the fly with `@hugomrdias/commp-native` when `pieceCid` is omitted.
 *
 * Mirrors `@filoz/synapse-core/sp`'s `uploadPieceStreaming` so `filecoin-cli`
 * uses native multi-threaded CommP hashing without modifying `synapse-core`.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/master/packages/synapse-core/src/sp/upload-streaming.ts
 */
export async function uploadPieceStreaming(
  options: UploadPieceStreamingOptions
): Promise<UploadPieceStreamingResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const dataStream = await toReadableStream(options.data, options.signal)
  const size = isUint8Array(options.data) ? options.data.length : options.size
  if (
    size != null &&
    (size < SIZE_CONSTANTS.MIN_UPLOAD_SIZE ||
      size > SIZE_CONSTANTS.MAX_UPLOAD_SIZE)
  ) {
    const error = new InvalidUploadSizeError(size)
    await dataStream.cancel(error).catch(() => undefined)
    throw error
  }

  let uploadUuid: string
  try {
    uploadUuid = await createUploadSession(options, fetchImpl)
  } catch (error) {
    await dataStream.cancel(error).catch(() => undefined)
    throw error
  }

  let pieceCidPromise: Promise<Piece.PieceCID>
  let pieceCidStream: TransformStream<Uint8Array, Uint8Array> | null = null
  if (options.pieceCid == null) {
    const { transform, result } = pieceCidTransformStream()
    pieceCidStream = transform
    pieceCidPromise = result
  } else {
    pieceCidPromise = Promise.resolve(options.pieceCid)
  }

  let bytesUploaded = 0
  let sizeError: InvalidUploadSizeError | undefined
  let trackingController:
    | TransformStreamDefaultController<Uint8Array>
    | undefined

  const trackingStream = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      trackingController = controller
    },
    transform(chunk, controller) {
      let bytes: Uint8Array
      if (isUint8Array(chunk)) {
        bytes = chunk
      } else if (ArrayBuffer.isView(chunk)) {
        bytes = new Uint8Array(
          (chunk as ArrayBufferView).buffer,
          (chunk as ArrayBufferView).byteOffset,
          (chunk as ArrayBufferView).byteLength
        )
      } else {
        controller.error(
          new TypeError(
            'Invalid chunk type: only Uint8Array and TypedArray are supported'
          )
        )
        return
      }
      bytesUploaded += bytes.length
      if (bytesUploaded > SIZE_CONSTANTS.MAX_UPLOAD_SIZE) {
        sizeError = new InvalidUploadSizeError(bytesUploaded)
        controller.error(sizeError)
        return
      }
      controller.enqueue(bytes)
    },
    flush(controller) {
      if (bytesUploaded < SIZE_CONSTANTS.MIN_UPLOAD_SIZE) {
        sizeError = new InvalidUploadSizeError(bytesUploaded)
        controller.error(sizeError)
      }
    },
  })

  const bodyStream = pieceCidStream
    ? dataStream.pipeThrough(trackingStream).pipeThrough(pieceCidStream)
    : dataStream.pipeThrough(trackingStream)

  const uploadURL = serviceURLJoin(
    `pdp/piece/uploads/${uploadUuid}`,
    options.serviceURL
  )

  try {
    let uploadResponse: Response
    try {
      uploadResponse = await fetchImpl(uploadURL, {
        method: 'PUT',
        body: bodyStream,
        headers: { 'Content-Type': 'application/octet-stream' },
        redirect: 'error',
        ...(options.signal ? { signal: options.signal } : {}),
        // Required by Node.js/undici when sending a ReadableStream request body.
        duplex: 'half',
      } as RequestInit)
    } catch (error) {
      if (sizeError && isSizeCause(error, sizeError)) {
        throw sizeError
      }
      if (isRedirectError(error)) {
        throw new UploadRedirectError(uploadURL.href, error)
      }
      throw error
    }

    if (!uploadResponse.ok) {
      const body = await readErrorText(uploadResponse)
      if (sizeError && SIZE_REJECTION_STATUSES.has(uploadResponse.status)) {
        throw sizeError
      }
      throw new UploadPieceError(body || `HTTP ${uploadResponse.status}`, {
        status: uploadResponse.status,
      })
    }
    if (uploadResponse.status !== 204) {
      await uploadResponse.body?.cancel().catch(() => undefined)
      throw new UploadPieceError(
        `Expected 204 No Content, got ${uploadResponse.status}`,
        { status: uploadResponse.status }
      )
    }
  } catch (error) {
    try {
      trackingController?.error(error)
    } catch {
      // Controller may already be closed or errored.
    }
    throw error
  }

  const pieceCid = await pieceCidPromise
  await finalizeUploadSession(options, uploadUuid, pieceCid, fetchImpl)

  if (options.waitForParked) {
    await SP.findPiece({
      serviceURL: options.serviceURL,
      pieceCid,
      poll: true,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  return { pieceCid, size: bytesUploaded }
}

/** Join a relative Curio PDP path onto `serviceURL`, preserving any base path. */
function serviceURLJoin(path: string, serviceURL: string): URL {
  const base = serviceURL.endsWith('/') ? serviceURL : `${serviceURL}/`
  return new URL(path, base)
}

/** Create a new Curio upload session (`POST /pdp/piece/uploads`). */
async function createUploadSession(
  options: UploadPieceStreamingOptions,
  fetchImpl: typeof globalThis.fetch
): Promise<string> {
  const url = serviceURLJoin('pdp/piece/uploads', options.serviceURL)
  const response = await postWithRetry(
    url,
    {
      retries: options.retryCount ?? DEFAULT_POST_RETRIES,
      retryDelay: options.retryDelay ?? RETRY_CONSTANTS.RETRY_DELAY,
      signal: options.signal,
    },
    fetchImpl
  )
  if (!response.ok) {
    const body = await readErrorText(response)
    throw new PostPieceError(body || `HTTP ${response.status}`, {
      status: response.status,
    })
  }
  if (response.status !== 201) {
    await response.body?.cancel().catch(() => undefined)
    throw new PostPieceError(`Expected 201 Created, got ${response.status}`, {
      status: response.status,
    })
  }
  const location = response.headers.get('Location')
  await response.body?.cancel().catch(() => undefined)
  if (!location) {
    throw new LocationHeaderError(
      'Upload session created but Location header missing'
    )
  }
  const match = location.match(/\/pdp\/piece\/uploads\/([a-fA-F0-9-]+)/)
  if (!match?.[1]) {
    throw new LocationHeaderError(`Invalid Location header format: ${location}`)
  }
  return match[1]
}

/** Finalize a Curio upload session with its computed PieceCID. */
async function finalizeUploadSession(
  options: UploadPieceStreamingOptions,
  uploadUuid: string,
  pieceCid: Piece.PieceCID,
  fetchImpl: typeof globalThis.fetch
): Promise<void> {
  const url = serviceURLJoin(
    `pdp/piece/uploads/${uploadUuid}`,
    options.serviceURL
  )
  const response = await postWithRetry(
    url,
    {
      body: JSON.stringify({
        pieceCid: pieceCid.toString(),
        read: options.read ?? 'public',
      }),
      headers: { 'Content-Type': 'application/json' },
      retries: options.retryCount ?? DEFAULT_POST_RETRIES,
      retryDelay: options.retryDelay ?? RETRY_CONSTANTS.RETRY_DELAY,
      signal: options.signal,
    },
    fetchImpl
  )
  if (!response.ok) {
    const body = await readErrorText(response)
    throw new FinalizeUploadError(body || `HTTP ${response.status}`, {
      status: response.status,
    })
  }
  await response.body?.cancel().catch(() => undefined)
  if (response.status !== 200) {
    throw new FinalizeUploadError(
      `Expected 200 OK for finalization, got ${response.status}`,
      { status: response.status }
    )
  }
}

/** Send a POST request with exponential backoff on network errors and 5xx/429. */
async function postWithRetry(
  url: URL,
  options: {
    body?: string | undefined
    headers?: Record<string, string> | undefined
    retries: number
    retryDelay: number
    signal?: AbortSignal | undefined
  },
  fetchImpl: typeof globalThis.fetch
): Promise<Response> {
  let attempt = 0
  for (;;) {
    options.signal?.throwIfAborted()
    const timeoutSignal = AbortSignal.timeout(RETRY_CONSTANTS.TIMEOUT)
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        ...(options.body === undefined ? {} : { body: options.body }),
        ...(options.headers ? { headers: options.headers } : {}),
        signal,
      })
      if (
        attempt < options.retries &&
        (response.status === 408 ||
          response.status === 429 ||
          response.status >= 500)
      ) {
        await response.body?.cancel().catch(() => undefined)
        await sleep(options.retryDelay * 2 ** attempt, options.signal)
        attempt++
        continue
      }
      return response
    } catch (error) {
      if (options.signal?.aborted || attempt >= options.retries) {
        throw error
      }
      await sleep(options.retryDelay * 2 ** attempt, options.signal)
      attempt++
    }
  }
}

/** Sleep for `ms` milliseconds, rejecting immediately if `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Normalize supported upload input types to a `ReadableStream<Uint8Array>`. */
async function toReadableStream(
  data: Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  signal?: AbortSignal
): Promise<ReadableStream<Uint8Array>> {
  if (isUint8Array(data)) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (data.length > 0) controller.enqueue(data)
        controller.close()
      },
    })
  }
  if (isReadableStream(data)) {
    return data
  }
  if (isAsyncIterable(data)) {
    return await readableStreamFromAsyncIterable(data, signal)
  }
  throw new TypeError(
    'Upload data must be a Uint8Array, ReadableStream, or AsyncIterable<Uint8Array>'
  )
}

/** Read an HTTP error body safely without throwing on a broken response stream. */
async function readErrorText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim()
  } catch {
    return ''
  }
}

/** Check whether a fetch error was caused by `redirect: 'error'`. */
function isRedirectError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  let current: unknown = error
  for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
    if (current.message === 'unexpected redirect') return true
    current = current.cause
  }
  return false
}

/** Check whether a fetch error wraps or coincides with a local size violation. */
function isSizeCause(
  error: unknown,
  sizeError: InvalidUploadSizeError
): boolean {
  if (error === sizeError) return true
  if (!(error instanceof Error)) return false
  if (error.cause == null || error.cause === sizeError) return true
  if (error.cause instanceof Error && error.cause.cause === sizeError) {
    return true
  }
  return false
}
