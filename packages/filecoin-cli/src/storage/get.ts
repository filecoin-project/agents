import { CliError } from 'clipact'
import { ErrorCodes, formatDisplayPath, notFound } from '../errors.ts'
import type { Fetch } from './types.ts'

/** Context passed to {@link FetchContentOptions.notFound} on HTTP 404. */
export type FetchNotFoundContext = {
  /** Final URL that returned 404, after any redirects. */
  url: string
  /** True when `fetch` followed at least one redirect before the 404. */
  redirected: boolean
}

/** Options for {@link fetchContent}. */
export type FetchContentOptions = {
  /** `Accept` header to send; it is kept across redirects. */
  accept?: string | undefined
  /** Error for a 404; defaults to `not_found` naming the URL. */
  notFound?: ((context: FetchNotFoundContext) => CliError) | undefined
  fetch?: Fetch | undefined
  signal?: AbortSignal | undefined
}

/**
 * Fetch retrieval content, following redirects such as filecoin-api's
 * `/get/{cid}`, and map failures to CLI errors: a 404 to `not_found`, a
 * 429 to `rate_limited`, and anything else that fails to
 * `service_unavailable`. Returns a response with a body.
 *
 * @see ../../../../docs/filecoin/retrieval.md
 */
export async function fetchContent(
  url: string,
  options: FetchContentOptions = {}
): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const response = await fetchFn(url, {
    signal: options.signal,
    ...(options.accept ? { headers: { accept: options.accept } } : {}),
  }).catch((error: unknown) => {
    if (options.signal?.aborted) throw error
    throw new CliError({
      code: 'service_unavailable',
      message: `Could not reach ${url}.`,
      cause: error,
    })
  })
  if (response.ok && response.body) {
    return response as Response & { body: ReadableStream<Uint8Array> }
  }
  await response.body?.cancel()
  const at = response.url || url
  if (response.status === 404) {
    throw (
      options.notFound?.({
        url: at,
        redirected: response.redirected || at !== url,
      }) ?? notFound(`${at} returned HTTP 404.`)
    )
  }
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after'))
    throw new CliError({
      code: 'rate_limited',
      message: `${at} limited the request rate.`,
      ...(Number.isFinite(retryAfter) && retryAfter > 0
        ? { retryAfterSeconds: retryAfter }
        : {}),
    })
  }
  throw new CliError({
    code: 'service_unavailable',
    message: `Retrieval from ${at} failed with HTTP ${response.status}.`,
  })
}

/** Error returned when `get` would overwrite an existing path. */
export function outputExists(path: string): CliError {
  return new CliError({
    code: ErrorCodes.outputExists,
    message: `${formatDisplayPath(path)} already exists.`,
    next: [
      {
        by: 'agent',
        description: 'Choose another path with --output',
      },
      {
        by: 'user',
        description: 'Delete or move the existing path if you want to reuse it',
      },
    ],
  })
}
