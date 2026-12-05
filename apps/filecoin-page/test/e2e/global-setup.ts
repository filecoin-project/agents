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
import { pieceLabel } from '../../src/shared/piece.ts'
import {
  buildDag,
  childOf,
  collect,
  type Dag,
  fakeWeb,
  pattern,
} from '../helpers/fixture.ts'
import { carOf, pieceOf, type StoredPiece } from '../helpers/pieces.ts'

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
  /** The root CID of a single-page app with a `_redirects` file, also at the DNSLink name `spa.test`. */
  redirects: string
  /** The root CID of a site whose `_redirects` file does not parse. */
  brokenRedirects: string
  /** The root CID of an encrypted folder's envelope. */
  envelope: string
  /** The root CID of a folder that holds that envelope. */
  envelopeFolder: string
  /** The root CID of a folder that holds the envelope and a web page beside it. */
  mixedFolder: string
  /** The private key of the wallet that owns the encrypted uploads. */
  ownerKey: `0x${string}`
  /** A share link that carries its key. */
  shareLink: string
  /** A share link that needs an Access key. */
  restrictedLink: string
  /** The Access key of the restricted link. */
  accessKey: string
  /** Pieces, each by its PieceCID v2 and the label of its origin. */
  pieces: Record<
    | 'folder'
    | 'file'
    | 'indexed'
    | 'envelope'
    | 'tampered'
    | 'large'
    | 'unknown',
    { cid: string; label: string }
  >
  /** The root CID of the CAR in the `folder` piece. */
  pieceFolderRoot: string
  /** The fragment of a share link for the `envelope` piece, with its key. */
  pieceShareFragment: string
  /** The fixture's origin, which is also the one storage provider. */
  provider: string
}

/** The most bytes of a piece the app built for these tests downloads. */
const MAX_PIECE_BYTES = 3 * 1024 * 1024

/** What the fixture serves about pieces. */
interface PieceFixture {
  /** Every piece the provider holds, by PieceCID. */
  held: Map<string, StoredPiece>
  /** The network whose index lists each piece. One that is missing is in no index. */
  network: Map<string, string>
  /** PieceCIDs the provider sends with one bit flipped. */
  tampered: Set<string>
  /** CIDs for which the router lists no gateway. */
  unlisted: Set<string>
  /** Data set metadata on mainnet, by owner address in lowercase. */
  dataSets: Map<string, Record<string, string>>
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
async function startFixture(
  dags: Dag[],
  names: Record<string, string>,
  pieces: PieceFixture
) {
  let web: ReturnType<typeof fakeWeb> | undefined
  /** Answer what the Filecoin API, a storage provider's piece routes, and IPNI's piece lookup answer. */
  const servePiece = (
    url: URL,
    origin: string,
    method: string | undefined
  ):
    | {
        status: number
        headers?: Record<string, string>
        body?: Uint8Array | string
      }
    | undefined => {
    const json = (body: unknown, status = 200) => ({
      status,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const [, first, second, third] = url.pathname.split('/')
    if (first === 'get' && second != null) {
      const network = url.searchParams.get('network') ?? 'mainnet'
      if (pieces.network.get(second) !== network)
        return json({ error: { code: 'not_found' } }, 404)
      return { status: 302, headers: { location: `${origin}/piece/${second}` } }
    }
    if (first === 'v1' && third === 'pieces') {
      const cid = url.searchParams.get('cid') ?? ''
      return json({
        data:
          pieces.network.get(cid) === second
            ? [{ cid, removed: false, providerId: '1' }]
            : [],
      })
    }
    if (first === 'v1' && third === 'data-sets') {
      const owner = url.searchParams.get('owner') ?? ''
      const metadata = pieces.dataSets.get(owner)
      return json({
        data:
          second === 'mainnet' && metadata != null
            ? [{ dataSetId: '7', metadata, deleted: false }]
            : [],
        nextCursor: null,
      })
    }
    if (first === 'v1' && third === 'providers')
      return json({ data: { serviceUrl: origin, active: true } })
    // Curio answers the old route with a redirect to the new one.
    if (first === 'piece' && second != null)
      return { status: 301, headers: { location: `/public/${second}` } }
    if (first === 'public' && second != null) {
      const piece = pieces.held.get(second)
      if (piece == null) return { status: 404, body: 'not found' }
      let { bytes } = piece
      if (pieces.tampered.has(second)) {
        bytes = bytes.slice()
        const middle = bytes.length >> 1
        bytes[middle] = (bytes[middle] as number) ^ 1
      }
      return {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          etag: `"${second}"`,
        },
        ...(method !== 'HEAD' && { body: bytes }),
      }
    }
    if (url.pathname.startsWith('/routing/')) {
      // No provider announces a piece endpoint, and the roots of some CARs have no gateway.
      const cid = url.pathname.split('/').at(-1) ?? ''
      if (
        url.searchParams.get('filter-protocols')?.includes('piece-http') ===
          true ||
        pieces.unlisted.has(cid)
      )
        return json({ Providers: null }, 404)
    }
    return undefined
  }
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
      const piece = servePiece(
        url,
        `http://${request.headers.host}`,
        request.method
      )
      if (piece != null) {
        response.writeHead(piece.status, { ...headers, ...piece.headers })
        response.end(piece.body)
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

  // A single-page app. Its `_redirects` file has a rule of each kind.
  const redirects = await buildDag({
    'index.html':
      '<!doctype html><title>App</title><p id="spa">App shell</p><script>document.getElementById("spa").dataset.route = location.pathname + location.search</script>',
    'missing.html':
      '<!doctype html><title>Missing</title><p id="custom-404">Custom not found</p>',
    'new/index.html':
      '<!doctype html><title>New</title><p id="new">New page</p>',
    'photo.svg': SVG,
    _redirects: [
      '# Every kind of rule, and the single-page app last.',
      '/old/* /new/ 301',
      '/posts/:id /new/?post=:id 302',
      '/pic/:id /photo.svg 200',
      '/away https://example.net/landing 302',
      `/elsewhere ipfs://${site.root}/about/ 302`,
      '/private/* /missing.html 404',
      '/gone /missing.html 410',
      '/* /index.html 200',
      '',
    ].join('\n'),
  })
  const brokenRedirects = await buildDag({
    'index.html':
      '<!doctype html><title>Broken</title><p id="broken-home">Home</p>',
    _redirects: '/ok /index.html 200\n/bad /index.html 999\n',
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

  const ownerKey = generatePrivateKey()
  const owner = privateKeyToAccount(ownerKey)
  const secret = memoryInput({
    'secret/notes.md': '# Secret notes\n\nOnly for you.\n',
    'secret/index.html':
      '<!doctype html><title>Secret site</title><link rel="stylesheet" href="/style.css"><p id="secret">Decrypted page</p><a id="more" href="/more">More</a><script>parent.document.title = "scripted"</script>',
    'secret/_redirects':
      '/old /more/ 301\n/away https://example.net/ 302\n/escape/:up /:up/../../../../index.html 301\n/* /missing.html 404\n',
    'secret/missing.html':
      '<!doctype html><title>Missing</title><p id="share-404">Not in the share</p>',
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
  const envelopeBytes = await collect(sealed.envelope)
  const envelopeDag = await buildDag(
    { 'encrypted.fee': envelopeBytes },
    { chunk: 64 * 1024, width: 174 }
  )
  const envelopeRoot = await childOf(envelopeDag, 'encrypted.fee')
  // The same envelope beside a web page, whose script would run on the origin a wallet's link opens on.
  const mixedDag = await buildDag(
    {
      'encrypted.fee': envelopeBytes,
      'index.html':
        '<!doctype html><title>Mixed</title><p id="mixed">Mixed</p>',
    },
    { chunk: 64 * 1024, width: 174 }
  )

  // Pieces. The provider holds every one, and the API's index lists all but `unknown`.
  const pieceFolder = await buildDag(
    {
      'README.md': '# Piece folder\n\nRead from a checked piece.\n',
      'notes/deep.txt': 'deep inside the piece\n',
      'clip.webm': clip,
    },
    { chunk: 64 * 1024, width: 174 }
  )
  const pieceSecret = memoryInput({
    'vault/piece-notes.md': '# Piece secret\n\nStored as a piece.\n',
  })
  const piecePlan = await planInnerCar(pieceSecret.input, pieceSecret.source)
  const pieceSealed = await encryptPlan(piecePlan, pieceSecret.source, {
    credentials: { owner },
    dataSets: [],
  })
  const pieceEnvelopeDag = await buildDag(
    { 'encrypted.fee': await collect(pieceSealed.envelope) },
    { chunk: 64 * 1024, width: 174 }
  )
  const stored = {
    // A CAR whose root no router lists, written root last as `filecoin put` writes it.
    folder: pieceOf(await carOf(pieceFolder, true)),
    // One file, on calibration only.
    file: pieceOf(
      new TextEncoder().encode(
        `A raw piece: one text file, stored without a CAR around it.\n${'line\n'.repeat(40)}`
      )
    ),
    // A CAR whose root has an IPFS origin: the stored website of the other tests.
    indexed: pieceOf(await carOf(site)),
    envelope: pieceOf(await carOf(pieceEnvelopeDag)),
    tampered: pieceOf(pattern(70_000, 11)),
    large: pieceOf(pattern(MAX_PIECE_BYTES + 1, 13)),
    // In no index: only a link that names the provider finds it.
    unknown: pieceOf(new TextEncoder().encode('not on chain yet\n'.repeat(8))),
  }
  const pieces: PieceFixture = {
    held: new Map(
      Object.values(stored).map((piece) => [piece.cid.toString(), piece])
    ),
    network: new Map(
      Object.entries(stored)
        .filter(([name]) => name !== 'unknown')
        .map(([name, piece]) => [
          piece.cid.toString(),
          name === 'file' ? 'calibration' : 'mainnet',
        ])
    ),
    tampered: new Set([stored.tampered.cid.toString()]),
    // The encrypted CAR's root stays listed: a share must not offer the root's origin even then.
    unlisted: new Set([pieceFolder.root.toString()]),
    // The owner's data set records the commitment, so the wallet signs once.
    dataSets: new Map([
      [
        owner.address.toLowerCase(),
        sealed.dataSetMetadata as Record<string, string>,
      ],
    ]),
  }

  const fixture = await startFixture(
    [site, folder, envelopeDag, mixedDag, redirects, brokenRedirects],
    {
      'site.test': `/ipfs/${site.root}`,
      'spa.test': `/ipfs/${redirects.root}`,
      'alias.test': '/ipns/site.test',
      'key.test':
        '/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
    },
    pieces
  )
  const pieceShare = await createShare({
    sender: { owner },
    rootCid: pieceEnvelopeDag.root,
    labels: pieceSealed.labels,
    mode: 'open',
    viewer: `http://localhost:${APP_PORT}/`,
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
    VITE_FILECOIN_API: fixture.origin,
    VITE_MAX_PIECE_BYTES: String(MAX_PIECE_BYTES),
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
    redirects: redirects.root.toString(),
    brokenRedirects: brokenRedirects.root.toString(),
    envelope: envelopeRoot.toString(),
    envelopeFolder: envelopeDag.root.toString(),
    mixedFolder: mixedDag.root.toString(),
    ownerKey,
    shareLink: share.link,
    restrictedLink: restricted.link,
    accessKey: restricted.accessKey as string,
    pieces: Object.fromEntries(
      Object.entries(stored).map(([name, piece]) => [
        name,
        { cid: piece.cid.toString(), label: pieceLabel(piece.cid) as string },
      ])
    ) as E2eContext['pieces'],
    pieceFolderRoot: pieceFolder.root.toString(),
    pieceShareFragment: pieceShare.link.slice(pieceShare.link.indexOf('#')),
    provider: fixture.origin,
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
