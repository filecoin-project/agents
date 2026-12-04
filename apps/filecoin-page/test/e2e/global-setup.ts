/**
 * What the browser tests run against, started once for the whole run: a
 * fake delegated router, a fake trustless gateway, and a fake DNS-over-HTTPS
 * resolver on localhost, and the app built against them and served with
 * `vite preview`, which runs the Worker in workerd.
 *
 * @see https://vitest.dev/config/globalsetup
 * @module
 */

import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createShare,
  encryptPlan,
  type InnerCarInput,
  type InputSource,
  planInnerCar,
} from '@filecoin-project/encryption'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { TestProject } from 'vitest/node'
import {
  buildDag,
  childOf,
  collect,
  type Dag,
  fakeWeb,
  pattern,
} from '../helpers/fixture.ts'

/** The port `vite preview` serves the app on. */
const APP_PORT = 4390
const here = new URL('../..', import.meta.url).pathname

/** What the setup tells the tests: where the app is, and what is stored. */
export interface E2eContext {
  /** The port the app is served on. */
  port: number
  /** The root CID of a folder with an `index.html`. */
  site: string
  /** The root CID of a folder without one. */
  folder: string
  /** The root CID of an encrypted folder's envelope. */
  envelope: string
  /** The root CID of a folder that holds that envelope. */
  envelopeFolder: string
  /** A share link that carries its key. */
  shareLink: string
  /** A share link that needs an Access key. */
  restrictedLink: string
  /** The Access key of the restricted link. */
  accessKey: string
}

declare module 'vitest' {
  interface ProvidedContext {
    e2e: E2eContext
  }
}

/** A one-page PDF that says "Hello PDF". */
function tinyPdf(): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length 44 >>\nstream\nBT /F1 24 Tf 40 100 Td (Hello PDF) Tj ET\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`
  return `${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#0b62d6"/></svg>'

/** A folder in memory as the encryption package's input. */
function memoryInput(tree: Record<string, string | Uint8Array>): {
  input: InnerCarInput
  source: InputSource
} {
  const encoder = new TextEncoder()
  const paths = Object.keys(tree).sort()
  const name = (paths[0] as string).split('/')[0] as string
  const bytes = (rel: string): Uint8Array => {
    const value = tree[`${name}/${rel}`] as string | Uint8Array
    return typeof value === 'string' ? encoder.encode(value) : value
  }
  return {
    input: {
      type: 'directory',
      name,
      entries: paths.map((path) => {
        const rel = path.slice(name.length + 1)
        return { type: 'file' as const, path: rel, size: bytes(rel).length }
      }),
    },
    source: {
      async *stream(path) {
        yield bytes(path)
      },
      read: (path, offset, length) =>
        Promise.resolve(bytes(path).slice(offset, offset + length)),
    },
  }
}

/** The fake router, gateway, and resolver, over HTTP. */
async function startFixture(dags: Dag[], names: Record<string, string>) {
  let web: ReturnType<typeof fakeWeb> | undefined
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
      const headers: Record<string, string> = {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
      }
      if (request.method === 'OPTIONS') {
        response.writeHead(204, headers).end()
        return
      }
      if (url.pathname === '/dns-query') {
        const name = (url.searchParams.get('name') ?? '').replace(
          /^_dnslink\./,
          ''
        )
        const value = names[name]
        const body =
          value == null
            ? { Status: 3 }
            : {
                Status: 0,
                Answer: [{ type: 16, TTL: 60, data: `"dnslink=${value}"` }],
              }
        response.writeHead(200, {
          ...headers,
          'content-type': 'application/dns-json',
        })
        response.end(JSON.stringify(body))
        return
      }
      const target = url.pathname.startsWith('/routing/')
        ? `${web?.router}${url.pathname}${url.search}`
        : url.href
      try {
        const answer = await (web as ReturnType<typeof fakeWeb>).fetch(target)
        answer.headers.forEach((value, key) => {
          headers[key] = value
        })
        response.writeHead(answer.status, headers)
        response.end(Buffer.from(await answer.arrayBuffer()))
      } catch {
        response.writeHead(500, headers).end('fixture error')
      }
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  web = fakeWeb(dags, { [origin]: {} })
  return { origin, web, close: () => server.close() }
}

/**
 * Build the content and the app, and serve both.
 *
 * @param project - The Vitest project, which carries values to the tests.
 * @returns A function that stops the servers.
 */
export default async function setup(project: TestProject): Promise<() => void> {
  const site = await buildDag({
    'index.html':
      '<!doctype html><title>Stored site</title><link rel="stylesheet" href="/style.css"><h1 id="hello">Hello from Filecoin</h1><script src="app.js"></script>',
    'style.css': 'h1 { color: rgb(1, 2, 3); }',
    'app.js': 'document.body.dataset.ran = "yes"',
    'about/index.html':
      '<!doctype html><title>About</title><p id="about">About page</p>',
    // A folder named like a file.
    'three.js/index.html':
      '<!doctype html><title>Three</title><p id="three">Folder page</p>',
  })

  const clip = new Uint8Array(
    readFileSync(new URL('./fixtures/clip.webm', import.meta.url))
  )
  const folder = await buildDag({
    'README.md':
      '# Fixture folder\n\nSome **bold** text.\n\n```ts\nconst answer: number = 42\n```\n\n![pic](img/pic.svg)\n\nMath: $e^{i\\pi} + 1 = 0$\n\n```mermaid\nflowchart LR\n  A[Browser] --> B[Provider]\n```\n',
    'src/main.ts':
      'export function greet(name: string): string {\n  return `hello ${name}`\n}\n',
    'guide.md':
      '# Guide\n\n[Jump to the section](#the-section)\n\nText.\n\n## The section\n\nMore text.\n',
    'img/pic.svg': SVG,
    'doc.pdf': tinyPdf(),
    'data.bin': pattern(300_000, 7),
    // A clip the browser can play and seek in: 4 seconds of VP8, 64 pixels square.
    'clip.webm': clip,
  })

  const owner = privateKeyToAccount(generatePrivateKey())
  const secret = memoryInput({
    'secret/notes.md': '# Secret notes\n\nOnly for you.\n',
    'secret/index.html':
      '<!doctype html><title>Secret site</title><link rel="stylesheet" href="/style.css"><p id="secret">Decrypted page</p><a id="more" href="/more">More</a><script>parent.document.title = "scripted"</script>',
    'secret/more/index.html':
      '<!doctype html><title>More</title><link rel="stylesheet" href="/style.css"><p id="more-page">Second page</p><img id="dot" src="dot.svg">',
    'secret/more/dot.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>',
    'secret/style.css': 'p { color: rgb(4, 5, 6); }',
    'secret/src/code.ts': 'export const hidden = true\n',
    'secret/clip.webm': clip,
  })
  const plan = await planInnerCar(secret.input, secret.source)
  const sealed = await encryptPlan(plan, secret.source, {
    credentials: { owner },
    dataSets: [],
  })
  const envelopeDag = await buildDag(
    { 'encrypted.fee': await collect(sealed.envelope) },
    { chunk: 64 * 1024, width: 174 }
  )
  const envelopeRoot = await childOf(envelopeDag, 'encrypted.fee')

  const fixture = await startFixture([site, folder, envelopeDag], {
    'site.test': `/ipfs/${site.root}`,
    'alias.test': '/ipns/site.test',
    'key.test':
      '/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
  })

  const share = await createShare({
    sender: { owner },
    rootCid: envelopeRoot,
    labels: sealed.labels,
    mode: 'open',
    viewer: `http://localhost:${APP_PORT}/`,
  })
  const restricted = await createShare({
    sender: { owner },
    rootCid: envelopeRoot,
    labels: sealed.labels,
    mode: 'restricted',
    viewer: `http://localhost:${APP_PORT}/`,
  })

  // Vitest marks its own process as a test run. The app is built for production.
  const {
    NODE_ENV: _mode,
    VITEST: _vitest,
    VITEST_MODE: _vitestMode,
    VITEST_POOL_ID: _pool,
    VITEST_WORKER_ID: _worker,
    ...parent
  } = process.env
  const env = {
    ...parent,
    VITE_ROUTERS: fixture.origin,
    VITE_DNS_RESOLVERS: `${fixture.origin}/dns-query`,
    VITE_ALLOW_HTTP: 'true',
    // The tests reach nothing outside localhost.
    VITE_FALLBACK_GATEWAYS: '',
  }
  const built = spawnSync('pnpm', ['build'], {
    cwd: here,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  if (built.status !== 0) throw new Error('the build failed')
  const preview = spawn(
    'pnpm',
    ['exec', 'vite', 'preview', '--port', String(APP_PORT), '--strictPort'],
    {
      cwd: here,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
      // Its own process group, so stopping it also stops the Vite process that pnpm starts.
      detached: true,
    }
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('vite preview did not start')),
      60_000
    )
    preview.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes(String(APP_PORT))) {
        clearTimeout(timer)
        resolve()
      }
    })
  })

  project.provide('e2e', {
    port: APP_PORT,
    site: site.root.toString(),
    folder: folder.root.toString(),
    envelope: envelopeRoot.toString(),
    envelopeFolder: envelopeDag.root.toString(),
    shareLink: share.link,
    restrictedLink: restricted.link,
    accessKey: restricted.accessKey as string,
  })

  return () => {
    process.kill(-(preview.pid as number))
    fixture.close()
    // The build in `dist` asks the local router and gateway of these tests. It goes, so that
    // nothing deploys it by mistake. A real build comes from `pnpm build`, or from Turborepo's cache.
    rmSync(`${here}dist`, { recursive: true, force: true })
    rmSync(`${here}.wrangler/deploy`, { recursive: true, force: true })
  }
}
