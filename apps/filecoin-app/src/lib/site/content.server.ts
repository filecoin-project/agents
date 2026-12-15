import { skills } from 'virtual:agent-skills'
import { env } from '@/config/env'
import { NETWORKS } from '@/lib/networks'
import {
  AI_CATALOG_TYPE,
  API_CATALOG_TYPE,
  aiCatalog,
  apiCatalog,
  integrationsJson,
  llmsTxt,
  markdownPath,
  robotsTxt,
  serverCardRedirect,
  serverCardUrl,
  sitemapXml,
} from './discovery'
import { MARKDOWN_TYPE } from './negotiate'
import { AGENTS_PAGE, SITE_PAGES, type SitePage } from './pages'

/** Markdown sources in `src/content`, keyed by file path. */
const CONTENT = import.meta.glob<string>('../../content/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
})

/**
 * Markdown source of a site page.
 *
 * @param page - Site page.
 */
export function pageMarkdown(page: SitePage) {
  const markdown = CONTENT[`../../content/${page.slug}.md`]
  if (markdown === undefined) {
    throw new Error(`Missing content for ${page.path}`)
  }
  return markdown
}

/**
 * Headers for files that agents fetch from other origins.
 *
 * @param type - Content type.
 */
function agentHeaders(type: string) {
  return {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
  }
}

/**
 * Respond with a page's Markdown.
 *
 * @param page - Site page.
 * @param method - Request method; `HEAD` gets no body.
 */
export function markdownResponse(page: SitePage, method: string) {
  return new Response(method === 'HEAD' ? null : pageMarkdown(page), {
    headers: {
      ...agentHeaders(`${MARKDOWN_TYPE}; charset=utf-8`),
      Vary: 'Accept',
    },
  })
}

/** One-sentence summary of the project, quoted at the top of `llms.txt`. */
const LLMS_SUMMARY =
  'Filecoin for Agents stores files and folders on Filecoin and returns links to share them, through a CLI, a read-only MCP server, or a web app with WebMCP tools for browser agents.'

/**
 * Context for `llms.txt`: one way in for each kind of agent, and a link to
 * the page that explains them. Each way in owns its own instructions, such
 * as the agent skill for the CLI, so this stays a router. `llms.txt` allows
 * no headings here, so the router is a bold lead-in.
 *
 * @param origin - Site origin.
 * @see ../../content/agents/index.md
 */
function llmsDetails(origin: string) {
  return [
    [
      '**Pick a way in.** Each kind of agent has one:',
      '',
      `- Agents with a shell, local or in the cloud, follow the [agent setup guide](${origin}/agents/setup.md). It installs the agent skill, which covers storing, retrieving, and verifying with the CLI.`,
      `- Browser agents open [the web app](${origin}/). Its WebMCP tools read the account and prepare the wallet owner's approval.`,
      `- Agents that only call remote tools add the read-only MCP server at \`${env.mcpUrl}\`, over Streamable HTTP. It cannot store content.`,
    ].join('\n'),
    `A person owns the wallet and approves every agent, which never holds the wallet key. [Agents](${origin}${markdownPath(AGENTS_PAGE.path)}) explains each way in.`,
  ]
}

/**
 * Respond with `llms.txt`, or `llms-full.txt` with every page inline.
 *
 * @param request - Incoming request, for the site origin.
 * @param full - Whether to include the pages' Markdown.
 * @see https://llmstxt.org
 */
export function llmsResponse(request: Request, full: boolean) {
  const origin = new URL(request.url).origin
  const index = llmsTxt({
    origin,
    summary: LLMS_SUMMARY,
    details: llmsDetails(origin),
    pages: SITE_PAGES,
    links: [
      {
        title: 'OpenAPI document',
        url: `${env.filApiUrl}/openapi.json`,
        description: 'REST API, OpenAPI 3.1',
      },
      {
        title: 'MCP server card',
        url: serverCardUrl(env.mcpUrl),
        description: 'MCP server, Streamable HTTP',
      },
      {
        title: 'AI Catalog',
        url: `${origin}/.well-known/ai-catalog.json`,
        description: "The site's agent artifacts: the MCP server card",
      },
      {
        title: 'filecoin CLI installer',
        url: `${env.filApiUrl}/install`,
        description:
          'Standalone filecoin binary installer for macOS and glibc Linux, no Node.js required',
      },
      {
        title: 'filecoin CLI Windows installer',
        url: `${env.filApiUrl}/install.ps1`,
        description:
          'Standalone filecoin PowerShell installer for Windows x64, no Node.js required',
      },
      {
        title: 'filecoin on npm',
        url: 'https://www.npmjs.com/package/filecoin',
        description:
          'Fallback npm package for the filecoin CLI, Node.js 24 or newer',
      },
      {
        title: '@filecoin-project/api-client on npm',
        url: 'https://www.npmjs.com/package/@filecoin-project/api-client',
        description:
          'Typed REST API client, generated from the OpenAPI document',
      },
      ...skills.map((skill) => ({
        title: `Agent skill: ${skill.name}`,
        url: `${origin}${skill.path}`,
        description: skill.description,
      })),
    ],
  })
  const body = full
    ? [index, ...SITE_PAGES.map((page) => pageMarkdown(page))].join('\n\n')
    : index
  return new Response(body, {
    headers: agentHeaders('text/plain; charset=utf-8'),
  })
}

/** Site paths listed in the sitemap: the site pages and each explorer. */
const SITEMAP_PATHS = [
  ...SITE_PAGES.map((page) => page.path),
  ...NETWORKS.map((network) => `/${network}`),
]

/**
 * Respond with the XML sitemap.
 *
 * @param request - Incoming request, for the site origin.
 * @see https://www.sitemaps.org/protocol.html
 */
export function sitemapResponse(request: Request) {
  const origin = new URL(request.url).origin
  return new Response(sitemapXml(origin, SITEMAP_PATHS), {
    headers: agentHeaders('application/xml; charset=utf-8'),
  })
}

/**
 * Respond with `robots.txt`, which points to the sitemap.
 *
 * @param request - Incoming request, for the site origin.
 * @see https://www.rfc-editor.org/rfc/rfc9309
 */
export function robotsResponse(request: Request) {
  const origin = new URL(request.url).origin
  return new Response(robotsTxt(origin), {
    headers: agentHeaders('text/plain; charset=utf-8'),
  })
}

/**
 * Respond with the RFC 9727 API catalog. A `HEAD` request gets the
 * `api-catalog` link relation the RFC requires, and no body.
 *
 * @param request - Incoming request.
 * @see https://www.rfc-editor.org/rfc/rfc9727#name-the-api-catalog-well-known-
 */
export function apiCatalogResponse(request: Request) {
  const headers = {
    ...agentHeaders(API_CATALOG_TYPE),
    Link: '</.well-known/api-catalog>; rel="api-catalog"',
  }
  const body =
    request.method === 'HEAD'
      ? null
      : JSON.stringify(apiCatalog(env.filApiUrl, env.mcpUrl), null, 2)
  return new Response(body, { headers })
}

/**
 * Respond with `/.well-known/integrations.json` for integrations.sh.
 *
 * @param request - Incoming request, for the site origin.
 * @see https://integrations.sh/publishing/
 */
export function integrationsResponse(request: Request) {
  const body =
    request.method === 'HEAD'
      ? null
      : JSON.stringify(
          integrationsJson(
            env.filApiUrl,
            env.mcpUrl,
            new URL(request.url).origin
          ),
          null,
          2
        )
  return new Response(body, { headers: agentHeaders('application/json') })
}

/**
 * Respond with `/.well-known/ai-catalog.json`, which lists filecoin-api's MCP
 * server card.
 *
 * @param request - Incoming request, for the site origin; `HEAD` gets no body.
 * @see https://ai-catalog.io
 */
export function aiCatalogResponse(request: Request) {
  const body =
    request.method === 'HEAD'
      ? null
      : JSON.stringify(
          aiCatalog(env.mcpUrl, new URL(request.url).origin),
          null,
          2
        )
  return new Response(body, { headers: agentHeaders(AI_CATALOG_TYPE) })
}

/** Redirect to filecoin-api's MCP server card. */
export function serverCardResponse() {
  return serverCardRedirect(env.mcpUrl)
}
