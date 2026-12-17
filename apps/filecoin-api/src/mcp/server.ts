import { z } from '@hono/zod-openapi'
import {
  type CallToolResult,
  McpServer,
  type SdkLogger,
} from '@modelcontextprotocol/server'
import {
  type Db,
  type DbFactory,
  type DbStats,
  type NetworkDb,
  openNetworkDb,
} from '../db.ts'
import { networkUnavailable, toErrorResponse } from '../errors.ts'
import { log } from '../log.ts'
import type { Bindings, Network, NetworkName } from '../networks.ts'
import { getDataSet, listDataSets } from '../queries/data-sets.ts'
import { getPiece, listDataSetPieces, listPieces } from '../queries/pieces.ts'
import { getProvider, listProviders } from '../queries/providers.ts'
import { getRail, listRailSettlements, listRails } from '../queries/rails.ts'
import {
  listSessionKeyEvents,
  listSessionKeys,
} from '../queries/session-keys.ts'
import { getStatus } from '../queries/status.ts'
import { NetworkSchema, PageQuery, UintInput } from '../schemas/common.ts'
import {
  filters,
  hasPieceSelector,
  PIECE_SELECTOR_MESSAGE,
} from '../schemas/queries.ts'
import {
  MCP_SERVER_ICONS,
  MCP_SERVER_NAME,
  MCP_SERVER_TITLE,
} from '../server-card.ts'
import { activeSpan, setAttributes } from '../tracing.ts'
import { searchDocs } from './docs-search.ts'
import { mcpLogger } from './logger.ts'

/** Dependencies for one MCP request. */
export interface McpContext {
  env: Bindings
  dbFactory: DbFactory
  dbStats: DbStats
  version: string
  requestId?: string
  /** Structured logger for MCP SDK diagnostics; defaults to {@link mcpLogger}. */
  logger?: SdkLogger
  /** Fetch for the docs search's calls to GitBook. */
  docsFetch: typeof fetch
  /** Keep the invocation alive for work after the response. */
  waitUntil: (promise: Promise<unknown>) => void
}

/** MCP server plus a function that closes the database clients it opened. */
export interface McpHandle {
  server: McpServer
  closeDbs: () => Promise<void>
}

/** Tool input schema: a `network` plus tool-specific fields. */
type ToolSchema = z.ZodObject<{ network: typeof NetworkSchema }>

/** A read-only tool, defined once and registered on each request's server. */
interface ToolDef {
  name: string
  /** Display name for clients, such as "List storage providers". */
  title: string
  description: string
  inputSchema: ToolSchema
  run: (
    db: Db,
    network: Network,
    args: Record<string, unknown>
  ) => Promise<unknown>
}

/** Build a tool input schema from tool-specific fields. */
function input<S extends z.ZodRawShape>(shape: S) {
  return z.object({
    network: NetworkSchema.describe('Filecoin network: calibration or mainnet'),
    ...shape,
  })
}

/** Define a tool; `run` receives the parsed input without `network`. */
function defineTool<S extends ToolSchema>(
  name: string,
  title: string,
  description: string,
  inputSchema: S,
  run: (
    db: Db,
    network: Network,
    args: Omit<z.output<S>, 'network'>
  ) => Promise<unknown>
): ToolDef {
  return { name, title, description, inputSchema, run: run as ToolDef['run'] }
}

const page = PageQuery.shape
const bool = z.boolean()

/**
 * Tool annotations shared by every tool: each reads indexed chain data or the
 * docs, so it changes nothing, and repeating a call has no extra effect.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/schema#toolannotations
 */
const ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const

/** Tool definitions, built once per isolate. */
const TOOLS: ToolDef[] = [
  defineTool(
    'get_status',
    'Get indexer status',
    'Indexer status: chain id and latest, safe and finalized indexed blocks.',
    input({}),
    async (db, network) => ({ data: await getStatus(db, network) })
  ),
  defineTool(
    'list_providers',
    'List storage providers',
    'List storage providers registered in the ServiceProviderRegistry.',
    input({ ...filters.providers(bool), ...page }),
    (db, network, q) => listProviders(db, network, q)
  ),
  defineTool(
    'get_provider',
    'Get storage provider',
    'Get one storage provider by id.',
    input({ providerId: UintInput }),
    async (db, network, q) => ({
      data: await getProvider(db, network, q.providerId),
    })
  ),
  defineTool(
    'list_data_sets',
    'List data sets',
    'List Warm Storage data sets, filtered by payer (paying client), provider, deleted or CDN.',
    input({ ...filters.dataSets(bool), ...page }),
    (db, network, q) => listDataSets(db, network, q)
  ),
  defineTool(
    'get_data_set',
    'Get data set',
    'Get one data set by id.',
    input({ dataSetId: UintInput }),
    async (db, network, q) => ({
      data: await getDataSet(db, network, q.dataSetId),
    })
  ),
  defineTool(
    'list_data_set_pieces',
    'List data set pieces',
    'List pieces in one data set, newest first.',
    input({ dataSetId: UintInput, ...filters.dataSetPieces(bool), ...page }),
    (db, network, q) => listDataSetPieces(db, network, q)
  ),
  defineTool(
    'get_piece',
    'Get piece',
    'Get one piece by data set id and piece id.',
    input({ dataSetId: UintInput, pieceId: UintInput }),
    async (db, network, q) => ({
      data: await getPiece(db, network, q.dataSetId, q.pieceId),
    })
  ),
  defineTool(
    'list_pieces',
    'Find pieces',
    'Find pieces across data sets by payer (paying client), PieceCID, IPFS root CID (ipfsRootCID metadata) or provider. Requires at least one of payer, pieceCid, rootCid or providerId.',
    input({ ...filters.pieces(bool), ...page }).refine(hasPieceSelector, {
      message: PIECE_SELECTOR_MESSAGE,
    }),
    (db, network, q) => listPieces(db, network, q)
  ),
  defineTool(
    'list_rails',
    'List payment rails',
    'List Filecoin Pay payment rails with current rate per epoch, lockup, state and settlement totals, in token units.',
    input({ ...filters.rails, ...page }),
    (db, network, q) => listRails(db, network, q)
  ),
  defineTool(
    'get_rail',
    'Get payment rail',
    'Get one payment rail by id with its current state.',
    input({ railId: UintInput }),
    async (db, network, q) => ({
      data: await getRail(db, network, q.railId),
    })
  ),
  defineTool(
    'list_rail_settlements',
    'List rail settlements',
    'List settlements of one payment rail, newest first.',
    input({ railId: UintInput, ...page }),
    (db, network, q) => listRailSettlements(db, network, q)
  ),
  defineTool(
    'list_session_keys',
    'List session keys',
    'List session keys with the latest expiry of each permission per (rootAddress, sessionAddress).',
    input({ ...filters.sessionKeys(bool), ...page }),
    (db, network, q) => listSessionKeys(db, network, q)
  ),
  defineTool(
    'list_session_key_events',
    'List session key events',
    'List raw session key authorization events, newest first.',
    input({ ...filters.sessionKeyEvents, ...page }),
    (db, network, q) => listSessionKeyEvents(db, network, q)
  ),
]

/** Input schema for the `search_docs` tool, built once per isolate. */
const SEARCH_DOCS_INPUT_SCHEMA = z.object({
  query: z.string().trim().min(1).max(500).describe('Search terms'),
})

/**
 * Build a stateless MCP server exposing read-only Filecoin onchain data
 * tools and a Filecoin docs search. Database clients are opened per network
 * on first use and closed after the request.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/server/tools
 */
export function buildMcpServer(ctx: McpContext): McpHandle {
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      title: MCP_SERVER_TITLE,
      version: ctx.version,
      icons: MCP_SERVER_ICONS,
    },
    {
      // The tool list is fixed per deployment and the Worker is stateless, so
      // it never emits `notifications/tools/list_changed`. Without this,
      // `McpServer` defaults `tools.listChanged` to `true`, which makes
      // 2026-07-28 clients hold `subscriptions/listen` SSE streams open until
      // disconnect.
      capabilities: {
        tools: { listChanged: false },
      },
      instructions:
        'Read-only Filecoin data: storage providers, data sets, pieces, Filecoin Pay rails and session keys. Every data tool takes a `network` (calibration or mainnet). Ids and block numbers are decimal strings. Token amounts are exact decimal strings in token units, such as 0.312 USDFC; a rail with `decimals: null` is in a token the API does not know, and its amounts stay in base units. Rail rates are per epoch: an epoch is 30 seconds, 2,880 a day. Times are ISO 8601. Addresses are lowercase. A field the indexer has no value for is null. List tools return 20 rows by default; pass `limit` (up to 200) for more and paginate with `cursor` from `nextCursor`. `search_docs` searches the Filecoin docs at docs.filecoin.io.',
      logger: ctx.logger ?? mcpLogger(ctx.requestId),
    }
  )
  const opened = new Map<NetworkName, NetworkDb>()

  /** Open a network's database once per request, on first tool use. */
  function use(name: NetworkName): NetworkDb {
    let n = opened.get(name)
    if (!n) {
      n = openNetworkDb(ctx.env, name, ctx.dbFactory, ctx.dbStats)
      if (!n) throw networkUnavailable(name)
      opened.set(name, n)
    }
    return n
  }

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: ANNOTATIONS,
      },
      // biome-ignore lint/suspicious/noExplicitAny: SDK infers args from the schema
      (async ({ network, ...args }: any) => {
        try {
          const n = use(network)
          const result = await tool.run(n.db, n.network, args)
          return {
            structuredContent: result as Record<string, unknown>,
          }
        } catch (error) {
          return toolError(error, tool.name, ctx.requestId)
        }
      }) as never
    )
  }

  server.registerTool(
    'search_docs',
    {
      title: 'Search Filecoin docs',
      description:
        'Search the Filecoin docs at docs.filecoin.io for concepts, guides and API references. Returns matching page excerpts with titles and links; append `.md` to a link to read the full page as Markdown.',
      inputSchema: SEARCH_DOCS_INPUT_SCHEMA,
      annotations: ANNOTATIONS,
    },
    async ({ query }): Promise<CallToolResult> => {
      try {
        const { content, status } = await searchDocs(query, {
          fetch: ctx.docsFetch,
          cache: caches.default,
          waitUntil: ctx.waitUntil,
        })
        setAttributes(activeSpan(), { 'filecoin.docs_search.cache': status })
        return { content }
      } catch (error) {
        return toolError(error, 'search_docs', ctx.requestId)
      }
    }
  )

  return {
    server,
    closeDbs: async () => {
      await Promise.all([...opened.values()].map((n) => n.close()))
    },
  }
}

/**
 * Turn a thrown error into an MCP tool error result. Errors outside the API
 * contract are logged and their details hidden.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/server/tools#error-handling
 */
function toolError(
  error: unknown,
  tool: string,
  requestId: string | undefined
): CallToolResult {
  const { body, unexpected } = toErrorResponse(error)
  if (unexpected) {
    log('error', {
      message: 'unhandled tool error',
      requestId,
      tool,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
  }
  return {
    isError: true,
    content: [
      { type: 'text', text: `${body.error.code}: ${body.error.message}` },
    ],
  }
}
