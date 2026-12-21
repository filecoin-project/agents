import { http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLI_MANIFEST_CACHE_KEY,
  CLI_MANIFEST_UPSTREAM_URL,
} from '../src/routes/cli-release.ts'
import { network, testApp } from './helpers.ts'

const VALID_SHA256 = 'a'.repeat(64)

const VALID_MANIFEST = {
  version: '0.10.0',
  platforms: {
    'darwin-arm64': {
      url: 'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/filecoin-darwin-arm64',
      sha256: VALID_SHA256,
    },
    'linux-x64': {
      url: 'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/filecoin-linux-x64',
      sha256: 'b'.repeat(64),
    },
  },
}

/** Serve GitHub's release manifest and count upstream reads. */
function manifestApp(respond: () => Response) {
  const upstream = vi.fn(respond)
  network.use(http.get(CLI_MANIFEST_UPSTREAM_URL, () => upstream()))
  const { request } = testApp()
  return { request, upstream }
}

describe('cli release routes', () => {
  beforeEach(async () => {
    await caches.default.delete(CLI_MANIFEST_CACHE_KEY)
  })

  it('serves /install with shellscript content type and etag', async () => {
    const { request } = testApp()
    const res = await request('/install')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(
      'text/x-shellscript; charset=utf-8'
    )
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('etag')).toBeTruthy()
    const body = await res.text()
    expect(body.startsWith('#!/bin/sh\n')).toBe(true)
    expect(body).toContain('https://api.filecoin.io/latest.json')
  })

  it('serves /install.ps1 with text/plain content type, cache headers, and etag', async () => {
    const { request } = testApp()
    const res = await request('/install.ps1')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    const etagHeader = res.headers.get('etag')
    expect(etagHeader).toBeTruthy()
    const body = await res.text()
    expect(body).toContain('https://api.filecoin.io/latest.json')
    expect(body).toContain('filecoin-windows-x64.exe')

    const notModified = await request('/install.ps1', {
      headers: { 'If-None-Match': etagHeader as string },
    })
    expect(notModified.status).toBe(304)
  })

  it('shares the cached GitHub release manifest across API hosts', async () => {
    const { request, upstream } = manifestApp(() =>
      Response.json(VALID_MANIFEST)
    )
    const first = await request('https://api.filecoin.io/latest.json')
    expect(first.status).toBe(200)
    expect(first.headers.get('x-cache')).toBe('miss')
    expect(first.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await first.json()).toEqual(VALID_MANIFEST)

    const second = await request('https://api.filecoin.cloud/latest.json')
    expect(second.status).toBe(200)
    expect(second.headers.get('x-cache')).toBe('hit')
    expect(await second.json()).toEqual(VALID_MANIFEST)
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('lowercases sha256 digests and strips unknown manifest keys', async () => {
    const platform = VALID_MANIFEST.platforms['darwin-arm64']
    const { request } = manifestApp(() =>
      Response.json({
        version: VALID_MANIFEST.version,
        extra: 'ignored',
        platforms: {
          'darwin-arm64': {
            ...platform,
            sha256: 'A'.repeat(64),
            signature: 'ignored',
          },
        },
      })
    )
    const res = await request('https://api.filecoin.io/latest.json')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      version: VALID_MANIFEST.version,
      platforms: { 'darwin-arm64': platform },
    })
  })

  it('returns 404 without caching when upstream manifest is not published yet', async () => {
    const { request, upstream } = manifestApp(
      () => new Response('Not Found', { status: 404 })
    )
    const res = await request('https://not-published.test/latest.json')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({
      error: {
        code: 'not_found',
        message: 'CLI release manifest is not published yet',
      },
    })
    await request('https://not-published.test/latest.json')
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['non-object payload', ['not-an-object']],
    ['empty version', { version: '', platforms: VALID_MANIFEST.platforms }],
    ['empty platforms', { version: '0.10.0', platforms: {} }],
    [
      'non-https asset url',
      {
        version: '0.10.0',
        platforms: {
          'darwin-arm64': {
            url: 'http://insecure.example/bin',
            sha256: VALID_SHA256,
          },
        },
      },
    ],
    [
      'invalid sha256',
      {
        version: '0.10.0',
        platforms: {
          'darwin-arm64': {
            url: 'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/filecoin-darwin-arm64',
            sha256: 'not-a-digest',
          },
        },
      },
    ],
  ])(
    'returns 503 when upstream manifest fails schema validation (%s)',
    async (_label, payload) => {
      const { request, upstream } = manifestApp(() => Response.json(payload))
      const res = await request('https://invalid-manifest.test/latest.json')
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(res.status).toBe(503)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toEqual({
        error: {
          code: 'service_unavailable',
          message: 'CLI release manifest is temporarily unavailable',
        },
      })
    }
  )
})
