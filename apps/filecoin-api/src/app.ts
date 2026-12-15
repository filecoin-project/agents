import { OpenAPIHono } from '@hono/zod-openapi'
import { Scalar } from '@scalar/hono-api-reference'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { etag } from 'hono/etag'
import { timing } from 'hono/timing'
import { type DbFactory, hyperdriveDb } from './db.ts'
import { errorBody, toErrorResponse } from './errors.ts'
import { checkHealth } from './health.ts'
import { log } from './log.ts'
import { handleMcp } from './mcp/http.ts'
import { mcpLogger } from './mcp/logger.ts'
import { buildMcpServer, type McpHandle } from './mcp/server.ts'
import { mcpUrl } from './mcp-host.ts'
import { rateLimit } from './middleware/rate-limit.ts'
import { requestId } from './middleware/request-id.ts'
import { requestTelemetry } from './middleware/telemetry.ts'
import { NETWORK_NAMES } from './networks.ts'
import { cliReleaseRoutes } from './routes/cli-release.ts'
import { validationHook } from './routes/hook.ts'
import { networkRoutes } from './routes/network.ts'
import { retrievalRoutes } from './routes/retrieval.ts'
import {
  mcpServerCard,
  SERVER_CARD_PATHS,
  SERVER_CARD_TYPE,
} from './server-card.ts'
import { activeSpan, recordError } from './tracing.ts'
import type { AppEnv } from './types.ts'

/**
 * API version reported in OpenAPI and MCP server info. release-please writes
 * the release version here and into `openapi.json`.
 *
 * @see https://github.com/googleapis/release-please/blob/main/docs/customizing.md#updating-arbitrary-files
 */
export const VERSION = '0.10.1' // x-release-please-version

/**
 * Version of the REST data routes, the first segment of their paths, such as
 * `/v1/mainnet/providers`. A breaking change to a route ships under the next
 * version, as the README's "Versioning and deprecation" section describes.
 */
export const API_VERSION = 'v1'

/**
 * Maximum number of per-origin OpenAPI documents or per-URL server cards kept
 * in memory per app instance. Production uses a small fixed set of hosts plus
 * occasional preview URLs.
 */
const MAX_CACHED_ORIGINS = 8

/** Pre-serialized JSON body for `GET /`. */
const INDEX_BODY = JSON.stringify({
  name: 'filecoin-api',
  version: VERSION,
  networks: NETWORK_NAMES,
  api: `/${API_VERSION}/{network}`,
  get: '/get/{cid}',
  openapi: '/openapi.json',
  docs: '/docs',
  mcp: '/mcp',
  serverCard: '/mcp/server-card',
})

/** RFC 8631 links advertised on `GET /`. */
const INDEX_LINK =
  '</openapi.json>; rel="service-desc"; type="application/json", </docs>; rel="service-doc"; type="text/html"'

/** Cached serialized server card together with its strong ETag. */
interface CachedServerCard {
  body: string
  etag: string
}

/**
 * Look up `key` in a Map kept in least-recently-used order, refreshing its
 * recency on a hit.
 */
function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key)
  if (value !== undefined) {
    cache.delete(key)
    cache.set(key, value)
  }
  return value
}

/**
 * Store `value` under `key` in a bounded Map, evicting the least-recently-used
 * entry when the cache is at `limit`.
 */
function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number) {
  cache.delete(key)
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

/**
 * Compute a strong quoted SHA-1 ETag matching Hono's `etag()` middleware so
 * cached responses skip per-request body hashing while keeping `If-None-Match`
 * revalidation.
 *
 * @see https://hono.dev/docs/middleware/builtin/etag
 * @see https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest
 */
async function computeEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-1',
    new TextEncoder().encode(body)
  )
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return `"${hex}"`
}

/**
 * OpenAPI document settings for a server origin. `/openapi.json` serves the
 * request's origin, and the committed `openapi.json` uses the production one.
 *
 * @param origin - Server URL listed in the document.
 * @see https://github.com/honojs/middleware/tree/main/packages/zod-openapi
 */
export function openApiConfig(origin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'filecoin-api',
      version: VERSION,
      description:
        'Read-only Filecoin data: storage providers, data sets, pieces, Filecoin Pay rails and session keys.',
    },
    servers: [{ url: origin }],
    tags: [
      { name: 'Status' },
      { name: 'Providers' },
      { name: 'Data sets' },
      { name: 'Pieces' },
      { name: 'Rails' },
      { name: 'Session keys' },
      { name: 'Retrieval' },
    ],
  }
}

/** Options for {@link createApp}. */
export interface AppOptions {
  /** Database client factory; tests inject fakes. */
  dbFactory?: DbFactory
  /** Fetch for the MCP docs search's calls to GitBook; tests inject fakes. */
  docsFetch?: typeof fetch
  /** Fetch for `/get/{cid}`'s IPNI lookups; tests inject fakes. */
  ipniFetch?: typeof fetch
  /** Fetch for `/latest.json`'s upstream manifest lookup; tests inject fakes. */
  releaseFetch?: typeof fetch
}

/**
 * Create the filecoin-api Hono app: REST routes under `/v1/{network}`, with
 * their unversioned aliases under `/{network}`, OpenAPI document, API
 * reference, the MCP endpoint and its server card.
 *
 * @see https://hono.dev/examples/zod-openapi
 */
export function createApp(options: AppOptions = {}) {
  const dbFactory = options.dbFactory ?? hyperdriveDb
  const docsFetch = options.docsFetch ?? ((input, init) => fetch(input, init))
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook })

  app.use(requestId)
  app.use(timing({ total: true, crossOrigin: true }))
  app.use(requestTelemetry)
  app.use(
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Accept',
        'Authorization',
        'Mcp-Session-Id',
        'Mcp-Protocol-Version',
        'Mcp-Method',
        'Mcp-Name',
        'Last-Event-ID',
      ],
      exposeHeaders: [
        'Link',
        'Mcp-Session-Id',
        'X-Request-Id',
        'Retry-After',
        'RateLimit-Policy',
        'Server-Timing',
      ],
    })
  )

  // RFC 8631 links from the API root to its description and docs, for
  // clients that start from the URL alone.
  app.get('/', (c) =>
    c.body(INDEX_BODY, 200, {
      'Content-Type': 'application/json',
      Link: INDEX_LINK,
    })
  )
  // Health queries every network's database, so it shares the API limit.
  app.get('/health', rateLimit('RATE_LIMIT_API'), async (c) => {
    const health = await checkHealth({
      env: c.env,
      dbFactory,
      dbStats: c.var.dbStats,
      waitUntil: (p) => c.executionCtx.waitUntil(p),
      requestId: c.var.requestId,
    })
    c.header('Cache-Control', 'no-store')
    return c.json(health, health.ok ? 200 : 503)
  })

  // The document only depends on the origin, so generate and serialize it once
  // per origin (bounded LRU) instead of rebuilding or stringifying on every hit.
  const openapiDocs = new Map<string, string>()
  app.get('/openapi.json', (c) => {
    const origin = new URL(c.req.url).origin
    let doc = lruGet(openapiDocs, origin)
    if (doc === undefined) {
      doc = JSON.stringify(app.getOpenAPI31Document(openApiConfig(origin)))
      lruSet(openapiDocs, origin, doc, MAX_CACHED_ORIGINS)
    }
    return c.body(doc, 200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    })
  })
  app.get('/docs', Scalar({ url: '/openapi.json', pageTitle: 'filecoin-api' }))

  app.on(['GET', 'DELETE'], '/mcp', (c) => {
    c.header('Allow', 'POST')
    return c.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Method not allowed: stateless server',
        },
        id: null,
      },
      405
    )
  })
  // The card changes only with a release or MCP_PUBLIC_URL, so cache its
  // serialized body and ETag per endpoint URL; Hono's `etag()` reuses the
  // precomputed header for `If-None-Match` without hashing on every hit.
  const serverCards = new Map<string, CachedServerCard>()
  app.on(
    'GET',
    SERVER_CARD_PATHS,
    rateLimit('RATE_LIMIT_API'),
    etag(),
    async (c) => {
      const url = mcpUrl(new URL(c.req.url), c.env)
      let cached = lruGet(serverCards, url)
      if (!cached) {
        const body = JSON.stringify(mcpServerCard(url, VERSION), null, 2)
        cached = { body, etag: await computeEtag(body) }
        lruSet(serverCards, url, cached, MAX_CACHED_ORIGINS)
      }
      return c.body(cached.body, 200, {
        'Content-Type': SERVER_CARD_TYPE,
        'Cache-Control': 'public, max-age=3600',
        ETag: cached.etag,
      })
    }
  )
  // Every Origin is valid. The spec asks servers to validate Origin against
  // DNS rebinding of local servers; this server is public and reads no
  // credentials, so a rebinding page gets nothing a direct request can't.
  // See "Security & Endpoint" in
  // https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
  app.post('/mcp', rateLimit('RATE_LIMIT_MCP'), async (c) => {
    const handles: McpHandle[] = []
    const logger = mcpLogger(c.var.requestId)
    const factory = () => {
      const handle = buildMcpServer({
        env: c.env,
        dbFactory,
        dbStats: c.var.dbStats,
        version: VERSION,
        requestId: c.var.requestId,
        logger,
        docsFetch,
        waitUntil: (p) => c.executionCtx.waitUntil(p),
      })
      handles.push(handle)
      return handle.server
    }
    try {
      return await handleMcp(c.req.raw, factory, logger)
    } finally {
      c.executionCtx.waitUntil(
        Promise.all(
          handles.map((h) => h.closeDbs().then(() => h.server.close()))
        )
      )
    }
  })

  const network = networkRoutes(dbFactory)
  app.route(`/${API_VERSION}`, network)
  // The paths from before versioning stay as aliases of v1, because released
  // CLIs, API clients and plugins call them. Mounting them through a plain
  // Hono app keeps them out of the OpenAPI document.
  app.route('/', new Hono<AppEnv>().route('/', network))
  app.route('/', retrievalRoutes(dbFactory, options.ipniFetch))
  app.route('/', cliReleaseRoutes(options.releaseFetch))

  app.notFound((c) => c.json(errorBody('not_found', 'Route not found'), 404))

  app.onError((error, c) => {
    const { status, body, unexpected } = toErrorResponse(error)
    if (unexpected) {
      recordError(activeSpan(), error)
      log('error', {
        message: 'unhandled error',
        requestId: c.var.requestId,
        path: c.req.path,
        error: error.message,
        stack: error.stack,
      })
    }
    return c.json(body, status)
  })

  return app
}
