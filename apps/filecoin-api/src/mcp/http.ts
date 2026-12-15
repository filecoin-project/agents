import {
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  isJsonContentType,
  isLegacyRequest,
  type McpServer,
  readRequestBody,
  type SdkLogger,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import { mcpLogger } from './logger.ts'

/**
 * Parse a JSON `POST` body once within the SDK's size limit so era
 * classification and downstream handling share the parsed value. Returns
 * `undefined` for non-POST, non-JSON, empty, oversized, or invalid bodies so
 * the SDK keeps its own 413, 415, and JSON-RPC parse-error responses.
 *
 * @param request - Incoming HTTP request to inspect via a clone.
 * @see https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 */
async function parseJsonPostBody(request: Request): Promise<unknown> {
  if (
    request.method.toUpperCase() !== 'POST' ||
    !isJsonContentType(request.headers.get('content-type')) ||
    Number(request.headers.get('content-length')) >
      DEFAULT_MAX_REQUEST_BODY_SIZE
  ) {
    return undefined
  }
  let clone: Request
  try {
    clone = request.clone()
  } catch {
    return undefined
  }
  try {
    const read = await readRequestBody(clone, DEFAULT_MAX_REQUEST_BODY_SIZE)
    if (read.tooLarge || read.text.length === 0) {
      await clone.body?.cancel().catch(() => undefined)
      return undefined
    }
    return JSON.parse(read.text) as unknown
  } catch {
    await clone.body?.cancel().catch(() => undefined)
    return undefined
  }
}

/**
 * Serve one MCP POST over Streamable HTTP, statelessly, for both protocol
 * eras. A 2025-era request, which carries no per-request `_meta` envelope,
 * gets a transport that answers with plain JSON; the SDK's own 2025-era
 * serving always answers with `text/event-stream`. A 2026-07-28 request goes
 * to `createMcpHandler`. Transport errors keep their JSON-RPC body, which
 * clients that speak both eras read to pick one.
 *
 * @param request - POST to the MCP endpoint.
 * @param factory - Builds a fresh server for this request.
 * @param logger - Structured logger for SDK HTTP diagnostics.
 * @see https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#backward-compatibility
 */
export async function handleMcp(
  request: Request,
  factory: () => McpServer,
  logger: SdkLogger = mcpLogger()
): Promise<Response> {
  const parsedBody = await parseJsonPostBody(request)
  if (parsedBody !== undefined) {
    await request.body?.cancel()
  }
  const requestOptions = parsedBody === undefined ? undefined : { parsedBody }
  if (await isLegacyRequest(request, parsedBody)) {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await factory().connect(transport)
    return await transport.handleRequest(request, requestOptions)
  }
  return await createMcpHandler(factory, { legacy: 'reject', logger }).fetch(
    request,
    requestOptions
  )
}
