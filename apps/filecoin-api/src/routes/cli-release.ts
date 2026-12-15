import { Hono } from 'hono'
import { etag } from 'hono/etag'
import * as z from 'zod'
import { errorBody } from '../errors.ts'
import installPs1Script from '../install.ps1?raw'
import installScript from '../install.sh?raw'
import { rateLimit } from '../middleware/rate-limit.ts'
import { CACHE_ORIGIN, staleWhileRevalidate } from '../swr-cache.ts'
import type { AppEnv } from '../types.ts'

/**
 * Upstream GitHub Release asset holding the latest `filecoin-cli` release
 * manifest, updated at the end of `.github/workflows/release.yml`.
 */
export const CLI_MANIFEST_UPSTREAM_URL =
  'https://github.com/filecoin-project/agents/releases/download/filecoin-cli-latest/latest.json'

/** Cache key of the proxied `latest.json` release manifest, shared across hostnames. */
export const CLI_MANIFEST_CACHE_KEY = new URL(
  '/__cache/v1/cli-latest',
  CACHE_ORIGIN
).href

/** Freshness window for cached `latest.json` responses (5 minutes). */
const MANIFEST_FRESH_MS = 5 * 60 * 1000

/** Maximum age a stale `latest.json` entry is kept in cache (24 hours). */
const MANIFEST_MAX_AGE_S = 24 * 60 * 60

/** Timeout for fetching `latest.json` from GitHub Releases. */
const MANIFEST_TIMEOUT_MS = 5_000

/** Maximum byte length accepted for `latest.json` so unbounded bodies cannot exhaust memory. */
const MANIFEST_MAX_BYTES = 64 * 1024

/** Matches a lowercase or uppercase 64-character hex SHA-256 digest. */
const SHA256_RE = /^[0-9a-f]{64}$/i

/** Zod schema for one platform binary entry in a `clipact` release manifest. */
const CliReleaseAssetSchema = z.object({
  url: z.string().startsWith('https://'),
  sha256: z
    .string()
    .regex(SHA256_RE)
    .transform((value) => value.toLowerCase()),
})

/** Zod schema for `latest.json` consumed by `/install` and `clipact`'s updater. */
const CliReleaseManifestSchema = z.object({
  version: z.string().min(1),
  platforms: z
    .record(z.string(), CliReleaseAssetSchema)
    .refine((platforms) => Object.keys(platforms).length > 0),
})

/** One platform binary entry in a `clipact` release manifest. */
export type CliReleaseAsset = z.output<typeof CliReleaseAssetSchema>

/** Shape of `latest.json` consumed by `/install` and `clipact`'s updater. */
export type CliReleaseManifest = z.output<typeof CliReleaseManifestSchema>

/**
 * Read a response body up to `maxBytes`, aborting early if the stream exceeds
 * the cap so an oversized upstream response cannot exhaust Worker memory.
 */
async function readBoundedText(
  res: Response,
  maxBytes: number
): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > maxBytes) {
    throw new Error(`Upstream manifest exceeded ${maxBytes} bytes`)
  }
  if (!res.body) {
    return ''
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(`Upstream manifest exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

/**
 * Fetch and validate `latest.json` from GitHub Releases. Returns `undefined`
 * on 404 so callers do not cache an unpublished manifest.
 */
async function fetchUpstreamManifest(
  fetchFn: typeof fetch
): Promise<CliReleaseManifest | undefined> {
  const res = await fetchFn(CLI_MANIFEST_UPSTREAM_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
  })
  if (res.status === 404) {
    return undefined
  }
  if (!res.ok) {
    throw new Error(`Upstream manifest returned HTTP ${res.status}`)
  }
  const text = await readBoundedText(res, MANIFEST_MAX_BYTES)
  const parsed: unknown = JSON.parse(text)
  const manifest = CliReleaseManifestSchema.safeParse(parsed)
  if (!manifest.success) {
    throw new Error('Upstream manifest failed schema validation')
  }
  return manifest.data
}

/**
 * Serve `GET /install` (the POSIX standalone installer), `GET /install.ps1`
 * (the Windows PowerShell standalone installer), and `GET /latest.json`
 * (cached proxy of the `filecoin-cli-latest` GitHub Release manifest). Mounted
 * on a plain Hono app so none of these routes enter `/openapi.json`.
 *
 * @see https://github.com/filecoin-project/agents/issues/259
 */
export function cliReleaseRoutes(
  releaseFetch: typeof fetch = (input, init) => fetch(input, init)
) {
  const routes = new Hono<AppEnv>()

  routes.get('/install', rateLimit('RATE_LIMIT_API'), etag(), (c) =>
    c.body(installScript, 200, {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    })
  )

  routes.get('/install.ps1', rateLimit('RATE_LIMIT_API'), etag(), (c) =>
    c.body(installPs1Script, 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    })
  )

  routes.get('/latest.json', rateLimit('RATE_LIMIT_API'), async (c) => {
    try {
      const { value, status } = await staleWhileRevalidate({
        cache: caches.default,
        key: CLI_MANIFEST_CACHE_KEY,
        freshMs: MANIFEST_FRESH_MS,
        maxAgeSeconds: MANIFEST_MAX_AGE_S,
        load: () => fetchUpstreamManifest(releaseFetch),
        waitUntil: (p) => c.executionCtx.waitUntil(p),
      })
      if (!value) {
        c.header('Cache-Control', 'no-store')
        return c.json(
          errorBody('not_found', 'CLI release manifest is not published yet'),
          404
        )
      }
      return c.body(`${JSON.stringify(value, null, 2)}\n`, 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
        'X-Cache': status,
      })
    } catch {
      c.header('Cache-Control', 'no-store')
      return c.json(
        errorBody(
          'service_unavailable',
          'CLI release manifest is temporarily unavailable'
        ),
        503
      )
    }
  })

  return routes
}
