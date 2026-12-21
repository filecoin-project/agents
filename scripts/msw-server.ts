import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { getResponse, type RequestHandler } from 'msw'

/**
 * Expose MSW routes on loopback for installers, CLI subprocesses and browsers
 * that run outside Vitest's process. POST requests carry JSON-RPC text.
 * @see https://nodejs.org/api/http.html#httpcreateserveroptions-requestlistener
 */
export async function serveHttp(
  routes: (origin: string) => RequestHandler[],
  headers: Record<string, string> = {}
) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const handlers = routes(origin)
  server.on('request', async (req, res) => {
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    try {
      const request = new Request(new URL(req.url ?? '/', origin), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'POST' ? await text(req) : undefined,
        signal: controller.signal,
      })
      const response = await getResponse(handlers, request)
      if (!response)
        throw new Error(`Unhandled ${request.method} ${request.url}`)
      if (response.type === 'error') {
        res.destroy()
        return
      }
      const body =
        req.method === 'HEAD'
          ? undefined
          : Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, {
        ...headers,
        ...Object.fromEntries(response.headers),
      })
      res.end(body)
    } catch (error) {
      if (controller.signal.aborted) return
      console.error(error)
      res.writeHead(500).end('fixture error')
    }
  })
  return {
    origin,
    /** Stop listening and release any connections waiting for a stalled reply. */
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
