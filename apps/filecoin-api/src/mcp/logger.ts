import type { SdkLogger } from '@modelcontextprotocol/server'
import { log } from '../log.ts'

/**
 * Format one console-style argument from the MCP SDK into a log string.
 */
function formatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) return arg.message
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}

/**
 * Build an MCP SDK logger that routes warnings through structured JSON logging
 * for Workers Logs. `debug` is omitted so the SDK discards debug diagnostics.
 *
 * @param requestId - Request ID attached to emitted log lines, when available.
 * @see https://developers.cloudflare.com/workers/observability/logs/workers-logs/
 */
export function mcpLogger(requestId?: string): SdkLogger {
  return {
    warn(...args: unknown[]) {
      log('warn', {
        message: args.map(formatArg).join(' '),
        source: 'mcp-sdk',
        ...(requestId !== undefined && { requestId }),
      })
    },
  }
}
