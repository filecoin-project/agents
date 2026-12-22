import {
  FinalizeUploadError,
  InvalidUploadSizeError,
  LocationHeaderError,
  PostPieceError,
  UploadPieceError,
  UploadRedirectError,
} from '@filoz/synapse-core/errors'
import * as Piece from '@filoz/synapse-core/piece'
import { describe, expect, it } from 'vitest'
import type { Fetch } from '../src/storage/types.ts'
import { uploadPieceStreaming } from '../src/storage/upload-streaming.ts'

/** Deterministic payload bytes for streaming upload tests. */
function payload(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 19 + 5) & 0xff
  }
  return bytes
}

describe('uploadPieceStreaming', () => {
  it('streams chunks, hashes with native CommP, and finalizes with matching PieceCID', async () => {
    const data = payload(512 * 1024 + 13)
    const expected = await Piece.calculate(data)
    const uuid = '11111111-2222-3333-4444-555555555555'
    const calls: string[] = []
    let receivedPut = new Uint8Array(0)
    let finalizedBody: { pieceCid: string; read: string } | undefined

    const mockFetch: Fetch = async (input, init) => {
      const url = input instanceof URL ? input : new URL(String(input))
      const method = init?.method ?? 'GET'
      calls.push(`${method} ${url.pathname}`)

      if (method === 'POST' && url.pathname === '/pdp/piece/uploads') {
        return new Response(null, {
          status: 201,
          headers: { Location: `/pdp/piece/uploads/${uuid}` },
        })
      }
      if (method === 'PUT' && url.pathname === `/pdp/piece/uploads/${uuid}`) {
        const body = init?.body as ReadableStream<Uint8Array>
        const parts: Uint8Array[] = []
        let total = 0
        for await (const chunk of body) {
          parts.push(chunk)
          total += chunk.length
        }
        receivedPut = new Uint8Array(total)
        let offset = 0
        for (const part of parts) {
          receivedPut.set(part, offset)
          offset += part.length
        }
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname === `/pdp/piece/uploads/${uuid}`) {
        finalizedBody = JSON.parse(String(init?.body)) as {
          pieceCid: string
          read: string
        }
        return new Response(null, { status: 200 })
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`)
    }

    async function* chunks() {
      await Promise.resolve()
      for (let i = 0; i < data.length; i += 64 * 1024) {
        yield data.subarray(i, Math.min(i + 64 * 1024, data.length))
      }
    }

    const result = await uploadPieceStreaming({
      serviceURL: 'https://provider.example',
      data: chunks(),
      size: data.length,
      fetch: mockFetch,
    })

    expect(calls).toEqual([
      'POST /pdp/piece/uploads',
      `PUT /pdp/piece/uploads/${uuid}`,
      `POST /pdp/piece/uploads/${uuid}`,
    ])
    expect(receivedPut).toEqual(data)
    expect(result.size).toBe(data.length)
    expect(result.pieceCid.toString()).toBe(expected.toString())
    expect(finalizedBody).toEqual({
      pieceCid: expected.toString(),
      read: 'public',
    })
  })

  it('retries transient 503 errors when creating and finalizing sessions', async () => {
    const data = payload(256)
    const pieceCid = await Piece.calculate(data)
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    let createAttempts = 0
    let finalizeAttempts = 0

    const mockFetch: Fetch = async (input, init) => {
      const url = input instanceof URL ? input : new URL(String(input))
      const method = init?.method ?? 'GET'

      if (method === 'POST' && url.pathname === '/pdp/piece/uploads') {
        createAttempts++
        if (createAttempts === 1) {
          return new Response('busy', { status: 503 })
        }
        return new Response(null, {
          status: 201,
          headers: { Location: `/pdp/piece/uploads/${uuid}` },
        })
      }
      if (method === 'PUT' && url.pathname === `/pdp/piece/uploads/${uuid}`) {
        const body = init?.body as ReadableStream<Uint8Array>
        for await (const _ of body) {
          // drain
        }
        return new Response(null, { status: 204 })
      }
      if (method === 'POST' && url.pathname === `/pdp/piece/uploads/${uuid}`) {
        finalizeAttempts++
        if (finalizeAttempts === 1) {
          return new Response('retry', { status: 503 })
        }
        return new Response(null, { status: 200 })
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`)
    }

    const result = await uploadPieceStreaming({
      serviceURL: 'https://provider.example/',
      data,
      pieceCid,
      retryDelay: 1,
      fetch: mockFetch,
    })

    expect(createAttempts).toBe(2)
    expect(finalizeAttempts).toBe(2)
    expect(result.pieceCid.toString()).toBe(pieceCid.toString())
  })

  it('maps size, session, redirect, upload, and finalize errors', async () => {
    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: new Uint8Array(0),
        fetch: async () => new Response(null, { status: 201 }),
      })
    ).rejects.toBeInstanceOf(InvalidUploadSizeError)

    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: payload(128),
        retryCount: 0,
        fetch: async () => new Response('nope', { status: 400 }),
      })
    ).rejects.toBeInstanceOf(PostPieceError)

    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: payload(128),
        retryCount: 0,
        fetch: async () => new Response(null, { status: 201 }),
      })
    ).rejects.toBeInstanceOf(LocationHeaderError)

    const uuid = '12345678-1234-1234-1234-1234567890ab'
    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: payload(128),
        retryCount: 0,
        fetch: (_url, init) => {
          if (init?.method === 'POST') {
            return Promise.resolve(
              new Response(null, {
                status: 201,
                headers: { Location: `/pdp/piece/uploads/${uuid}` },
              })
            )
          }
          const err = new TypeError('fetch failed', {
            cause: new Error('unexpected redirect'),
          })
          return Promise.reject(err)
        },
      })
    ).rejects.toBeInstanceOf(UploadRedirectError)

    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: payload(128),
        retryCount: 0,
        fetch: (_url, init) => {
          if (init?.method === 'POST') {
            return Promise.resolve(
              new Response(null, {
                status: 201,
                headers: { Location: `/pdp/piece/uploads/${uuid}` },
              })
            )
          }
          return Promise.resolve(new Response('bad upload', { status: 500 }))
        },
      })
    ).rejects.toBeInstanceOf(UploadPieceError)

    let step = 0
    await expect(
      uploadPieceStreaming({
        serviceURL: 'https://provider.example',
        data: payload(128),
        retryCount: 0,
        fetch: async (_url, init) => {
          step++
          if (step === 1) {
            return new Response(null, {
              status: 201,
              headers: { Location: `/pdp/piece/uploads/${uuid}` },
            })
          }
          if (step === 2) {
            const body = init?.body as ReadableStream<Uint8Array>
            for await (const _ of body) {
              // drain
            }
            return new Response(null, { status: 204 })
          }
          return new Response('mismatch', { status: 400 })
        },
      })
    ).rejects.toBeInstanceOf(FinalizeUploadError)
  })

  it('cancels the source stream when the PUT returns a non-OK or non-204 status', async () => {
    const uuid = '12345678-1234-1234-1234-1234567890cd'
    for (const status of [500, 200]) {
      const { promise: cancelled, resolve: markCancelled } =
        Promise.withResolvers<unknown>()
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(payload(128))
        },
        cancel(reason) {
          markCancelled(reason)
        },
      })

      await expect(
        uploadPieceStreaming({
          serviceURL: 'https://provider.example',
          data: source,
          retryCount: 0,
          fetch: (_url, init) => {
            if (init?.method === 'POST') {
              return Promise.resolve(
                new Response(null, {
                  status: 201,
                  headers: { Location: `/pdp/piece/uploads/${uuid}` },
                })
              )
            }
            return Promise.resolve(new Response('rejected', { status }))
          },
        })
      ).rejects.toBeInstanceOf(UploadPieceError)

      expect(await cancelled).toBeInstanceOf(UploadPieceError)
    }
  })
})
