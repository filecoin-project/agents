import assert from 'node:assert/strict'
import { ApiError, createApiClient, unwrap } from '@filecoin-project/api-client'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest'

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const STATUS = 'https://api.filecoin.io/v1/mainnet/status'

describe('createApiClient', () => {
  it('calls the production API by default', async () => {
    server.use(http.get(STATUS, () => HttpResponse.json({ chainId: 314 })))
    const status = unwrap(
      await createApiClient().GET('/v1/{network}/status', {
        params: { path: { network: 'mainnet' } },
      })
    )
    assert.deepEqual(status, { chainId: 314 })
  })
})

describe('unwrap', () => {
  it('throws the API error code and message', async () => {
    server.use(
      http.get('https://api.filecoin.io/v1/mainnet/providers/1', () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'Provider not found' } },
          { status: 404 }
        )
      )
    )
    const result = await createApiClient().GET(
      '/v1/{network}/providers/{providerId}',
      {
        params: { path: { network: 'mainnet', providerId: '1' } },
      }
    )
    assert.throws(
      () => unwrap(result),
      (error) =>
        ApiError.isNotFound(error) &&
        error.code === 'not_found' &&
        error.message === 'Provider not found'
    )
  })

  it('falls back to the HTTP status text', async () => {
    server.use(
      http.get(STATUS, () =>
        HttpResponse.text('bad gateway', {
          status: 502,
          statusText: 'Bad Gateway',
        })
      )
    )
    const result = await createApiClient().GET('/v1/{network}/status', {
      params: { path: { network: 'mainnet' } },
    })
    assert.throws(
      () => unwrap(result),
      new ApiError(502, 'http_error', 'Bad Gateway')
    )
  })
})
