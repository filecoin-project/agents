import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { withMcpHosts } from '../src/mcp-host.ts'
import {
  CLI_MANIFEST_CACHE_KEY,
  CLI_MANIFEST_UPSTREAM_URL,
} from '../src/routes/cli-release.ts'
import { testApp } from './helpers.ts'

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
    expect(body.length).toBeGreaterThan(0)
    expect(body).toContain('Set-StrictMode -Version Latest')
    expect(body).toContain('https://api.filecoin.io/latest.json')
    expect(body).toContain('filecoin-windows-x64.exe')

    const notModified = await request('/install.ps1', {
      headers: { 'If-None-Match': etagHeader as string },
    })
    expect(notModified.status).toBe(304)
  })

  it('proxies and caches latest.json from GitHub Releases', async () => {
    const releaseFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify(VALID_MANIFEST), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    )
    const { request } = testApp(undefined, {}, { releaseFetch })

    const first = await request('https://cache-hit.test/latest.json')
    expect(first.status).toBe(200)
    expect(first.headers.get('x-cache')).toBe('miss')
    expect(first.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await first.json()).toEqual(VALID_MANIFEST)
    expect(releaseFetch).toHaveBeenCalledTimes(1)
    expect(releaseFetch.mock.calls[0]?.[0]).toBe(CLI_MANIFEST_UPSTREAM_URL)

    const second = await request('https://cache-hit.test/latest.json')
    expect(second.status).toBe(200)
    expect(second.headers.get('x-cache')).toBe('hit')
    expect(await second.json()).toEqual(VALID_MANIFEST)
    expect(releaseFetch).toHaveBeenCalledTimes(1)
  })

  it('shares cached latest.json across hostnames', async () => {
    const releaseFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify(VALID_MANIFEST), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    )
    const { request } = testApp(undefined, {}, { releaseFetch })

    const first = await request('https://api.filecoin.io/latest.json')
    expect(first.status).toBe(200)
    expect(first.headers.get('x-cache')).toBe('miss')

    const second = await request('https://api.filecoin.cloud/latest.json')
    expect(second.status).toBe(200)
    expect(second.headers.get('x-cache')).toBe('hit')
    expect(await second.json()).toEqual(VALID_MANIFEST)
    expect(releaseFetch).toHaveBeenCalledTimes(1)
  })

  it('lowercases sha256 digests and strips unknown manifest keys', async () => {
    const releaseFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            version: '0.10.0',
            extra: 'ignored',
            platforms: {
              'darwin-arm64': {
                url: 'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/filecoin-darwin-arm64',
                sha256: 'A'.repeat(64),
                signature: 'ignored',
              },
            },
          }),
          { status: 200 }
        )
      )
    )
    const { request } = testApp(undefined, {}, { releaseFetch })

    const res = await request('https://api.filecoin.io/latest.json')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      version: '0.10.0',
      platforms: {
        'darwin-arm64': {
          url: 'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/filecoin-darwin-arm64',
          sha256: VALID_SHA256,
        },
      },
    })
  })

  it('returns 404 without caching when upstream manifest is not published yet', async () => {
    const releaseFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response('Not Found', { status: 404 }))
    )
    const { request } = testApp(undefined, {}, { releaseFetch })

    const res = await request('https://not-published.test/latest.json')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({
      error: {
        code: 'not_found',
        message: 'CLI release manifest is not published yet',
      },
    })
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
      const badFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(JSON.stringify(payload), { status: 200 }))
      )
      const { request } = testApp(undefined, {}, { releaseFetch: badFetch })

      const res = await request('https://invalid-manifest.test/latest.json')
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

  it('does not expose /install, /install.ps1, or /latest.json on MCP-only hosts', async () => {
    const worker = withMcpHosts(createApp())
    const env = { MCP_HOSTS: 'mcp.filecoin.io' } as Parameters<
      typeof worker.fetch
    >[1]
    const ctx = {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext

    const installRes = await worker.fetch(
      new Request('https://mcp.filecoin.io/install'),
      env,
      ctx
    )
    expect(installRes.status).toBe(404)

    const installPs1Res = await worker.fetch(
      new Request('https://mcp.filecoin.io/install.ps1'),
      env,
      ctx
    )
    expect(installPs1Res.status).toBe(404)

    const manifestRes = await worker.fetch(
      new Request('https://mcp.filecoin.io/latest.json'),
      env,
      ctx
    )
    expect(manifestRes.status).toBe(404)
  })
})
