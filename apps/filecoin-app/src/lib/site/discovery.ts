/**
 * Builders for the files agents use to discover the site: `llms.txt`, the
 * API catalog, the AI Catalog, and the redirect to filecoin-api's MCP server
 * card. The `@hugomrdias/vite-plugin-agent-skills` plugin writes the agent
 * skills index.
 */

/** A page with a Markdown version, as listed in `llms.txt`. */
export interface LlmsPage {
  /** Site path, such as `/docs/cli`. */
  path: string
  /** Page title. */
  title: string
  /** One-sentence description. */
  description: string
}

/**
 * Build `llms.txt`: a Markdown index of the site for language models.
 *
 * @param options.origin - Site origin, such as `https://poc.filecoin.cloud`.
 * @param options.summary - One-sentence summary of the site, shown as a quote.
 * @param options.details - Markdown blocks, such as paragraphs and lists,
 *   that an agent should know before it reads the pages.
 * @param options.pages - Pages with Markdown versions.
 * @param options.links - Other resources, each a title and an absolute URL.
 * @see https://llmstxt.org
 */
export function llmsTxt(options: {
  origin: string
  summary: string
  details: string[]
  pages: LlmsPage[]
  links: { title: string; url: string; description: string }[]
}) {
  const docs = options.pages.map(
    (page) =>
      `- [${page.title}](${options.origin}${markdownPath(page.path)}): ${page.description}`
  )
  const links = options.links.map(
    (link) => `- [${link.title}](${link.url}): ${link.description}`
  )
  return [
    '# Filecoin for Agents',
    '',
    `> ${options.summary}`,
    '',
    ...options.details.flatMap((block) => [block, '']),
    '## Docs',
    '',
    ...docs,
    '',
    '## Optional',
    '',
    ...links,
    '',
  ].join('\n')
}

/**
 * Path of a page's Markdown version: `/` becomes `/index.md`, and other
 * paths get a `.md` suffix.
 *
 * @param path - Site path.
 */
export function markdownPath(path: string) {
  return path === '/' ? '/index.md' : `${path}.md`
}

/** Media type of an RFC 9727 API catalog. */
export const API_CATALOG_TYPE =
  'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"'

/**
 * Build the RFC 9727 API catalog: a linkset that points to filecoin-api, its
 * OpenAPI document, its reference docs, and, as an `item`, its MCP server.
 * integrations.sh reads MCP endpoints from `item` links.
 *
 * @param apiUrl - filecoin-api origin.
 * @param mcpUrl - filecoin-api MCP server URL.
 * @see https://www.rfc-editor.org/rfc/rfc9727
 */
export function apiCatalog(apiUrl: string, mcpUrl: string) {
  return {
    linkset: [
      {
        anchor: `${apiUrl}/`,
        'service-desc': [
          { href: `${apiUrl}/openapi.json`, type: 'application/json' },
        ],
        'service-doc': [{ href: `${apiUrl}/docs`, type: 'text/html' }],
        status: [{ href: `${apiUrl}/health`, type: 'application/json' }],
        item: [{ href: mcpUrl }],
      },
    ],
  }
}

/**
 * Build `/.well-known/integrations.json`, the owner declaration that
 * integrations.sh reads: filecoin-api's REST API and MCP server, which need no
 * credentials, and the `filecoin` CLI, which needs a session key. Each entry is
 * marked as declared by this file.
 *
 * @param apiUrl - filecoin-api origin.
 * @param mcpUrl - filecoin-api MCP server URL.
 * @param siteUrl - Site origin, which serves this file and the docs.
 * @see https://integrations.sh/publishing/
 * @see https://github.com/UsefulSoftwareCo/integrations/blob/main/src/lib/discovery-schema.ts
 */
export function integrationsJson(
  apiUrl: string,
  mcpUrl: string,
  siteUrl: string
) {
  const basis = {
    via: 'declared',
    source: `${siteUrl}/.well-known/integrations.json`,
  }
  return {
    version: 3,
    summary:
      'Filecoin for Agents stores files and folders on Filecoin with an npm CLI, and serves Filecoin storage data through a public, read-only REST API and MCP server.',
    credentials: {
      filecoin_session_key: {
        type: 'signature',
        label: 'filecoin session key',
        generateUrl: 'https://pay.filecoin.cloud/console/session-keys',
        setup: [
          'Run `filecoin login`. It makes a session key on the machine and returns a Filecoin Pay console approval link, which the wallet owner opens to approve the key with their wallet. The CLI finds the approval on chain.',
          'For CI or a cloud agent, create and authorize a key on the Filecoin Pay console session keys page instead. Set `FILECOIN_SESSION_KEY` to its `SESSION_KEY` value and `FILECOIN_ROOT_ADDRESS` to its `WALLET_ADDRESS` value.',
          'The key signs storage requests until it expires or the owner revokes it. It cannot withdraw or transfer funds, but it can spend the Filecoin Pay deposit on storage fees and lockups.',
        ].join('\n\n'),
        fields: {
          sessionKey: {
            secret: true,
            description: 'The session key, as FILECOIN_SESSION_KEY.',
          },
          rootAddress: {
            secret: false,
            description:
              'The wallet address that approved the key, as FILECOIN_ROOT_ADDRESS.',
          },
        },
      },
    },
    surfaces: [
      {
        slug: 'filecoin-api',
        name: 'filecoin-api REST API',
        type: 'http',
        url: `${apiUrl}/`,
        spec: `${apiUrl}/openapi.json`,
        docs: `${siteUrl}/docs/api`,
        basis,
        auth: { status: 'none', basis },
      },
      {
        slug: 'filecoin-mcp',
        name: 'filecoin-api MCP server',
        type: 'mcp',
        url: mcpUrl,
        transports: ['streamable-http'],
        docs: `${siteUrl}/agents/mcp`,
        basis,
        auth: { status: 'none', basis },
      },
      {
        slug: 'filecoin-cli',
        name: 'filecoin CLI',
        type: 'cli',
        command: 'filecoin',
        packages: [
          {
            registryType: 'npm',
            identifier: 'filecoin',
            runtimeHint: 'npx',
          },
        ],
        docs: `${siteUrl}/docs/cli`,
        basis,
        auth: {
          status: 'required',
          entries: [
            {
              use: [
                {
                  id: 'filecoin_session_key',
                  mechanics: {
                    source: 'cli',
                    command: 'filecoin login',
                    env: ['FILECOIN_SESSION_KEY', 'FILECOIN_ROOT_ADDRESS'],
                  },
                },
              ],
              basis,
            },
          ],
        },
      },
    ],
  }
}

/**
 * URL of filecoin-api's MCP server card: `<streamable-http-url>/server-card`,
 * the location SEP-2127 reserves.
 *
 * @param mcpUrl - filecoin-api MCP server URL.
 * @see https://github.com/modelcontextprotocol/experimental-ext-server-card/blob/main/docs/discovery.md#hosted-server-card-location
 */
export function serverCardUrl(mcpUrl: string) {
  return `${mcpUrl}/server-card`
}

/**
 * Redirect a request for the site's MCP server card to filecoin-api's card.
 * The site keeps the `.well-known` paths of older SEP-2127 drafts, because
 * scanners still check them. A redirect, not a proxy: a server-side fetch from
 * the `filecoin.cloud` zone to `mcp.filecoin.io` fails.
 *
 * @param mcpUrl - filecoin-api MCP server URL.
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-308-permanent-redirect
 */
export function serverCardRedirect(mcpUrl: string) {
  return new Response(null, {
    status: 308,
    headers: {
      Location: serverCardUrl(mcpUrl),
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=300',
    },
  })
}

/** Media type of an AI Catalog. */
export const AI_CATALOG_TYPE = 'application/ai-catalog+json'

/**
 * Build `/.well-known/ai-catalog.json`: an AI Catalog that lists
 * filecoin-api's MCP server card. The entry's identifier maps the card's name,
 * `io.filecoin/mcp`, to `urn:air:filecoin.io:mcp:mcp`. The entry repeats none
 * of the card's title, description, or version, so they cannot drift.
 *
 * @param mcpUrl - filecoin-api MCP server URL.
 * @param siteUrl - Site origin, for the host's documentation link.
 * @see https://ai-catalog.io
 * @see https://github.com/modelcontextprotocol/experimental-ext-server-card/blob/main/docs/discovery.md#ai-catalog
 */
export function aiCatalog(mcpUrl: string, siteUrl: string) {
  return {
    specVersion: '1.0',
    host: {
      displayName: 'Filecoin for Agents',
      documentationUrl: `${siteUrl}/agents`,
    },
    entries: [
      {
        identifier: 'urn:air:filecoin.io:mcp:mcp',
        type: 'application/mcp-server-card+json',
        url: serverCardUrl(mcpUrl),
      },
    ],
  }
}

/**
 * Build an XML sitemap of absolute page URLs.
 *
 * @param origin - Site origin, such as `https://poc.filecoin.cloud`.
 * @param paths - Site paths to list, each starting with `/`.
 * @see https://www.sitemaps.org/protocol.html
 */
export function sitemapXml(origin: string, paths: string[]) {
  const urls = paths.map(
    (path) => `  <url><loc>${escapeXml(`${origin}${path}`)}</loc></url>`
  )
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n')
}

/**
 * Escape the characters XML reserves in text.
 *
 * @param text - Text to escape.
 */
function escapeXml(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * Build `robots.txt`: allow every crawler and point to the sitemap.
 *
 * @param origin - Site origin.
 * @see https://www.rfc-editor.org/rfc/rfc9309
 */
export function robotsTxt(origin: string) {
  return [
    'User-agent: *',
    'Allow: /',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n')
}

/**
 * Build the schema.org `SoftwareApplication` that describes Filecoin for Agents, for a
 * JSON-LD script on the landing page.
 *
 * @param options.origin - Site origin.
 * @param options.description - One-sentence description.
 * @param options.image - Absolute URL of the social image.
 * @see https://schema.org/SoftwareApplication
 */
export function softwareApplication(options: {
  origin: string
  description: string
  image: string
}) {
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Filecoin for Agents',
    description: options.description,
    url: `${options.origin}/`,
    image: options.image,
    applicationCategory: 'DeveloperApplication',
    sameAs: ['https://github.com/filecoin-project/agents'],
  }
}

/**
 * Serialize a value as JSON that is safe inside an HTML `<script>` element.
 *
 * @param value - Value to serialize.
 * @see https://html.spec.whatwg.org/multipage/scripting.html#restrictions-for-contents-of-script-elements
 */
export function scriptJson(value: unknown) {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}
