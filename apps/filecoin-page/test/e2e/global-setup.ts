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
import { createShare } from '@filecoin-project/encryption'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { TestProject } from 'vitest/node'
import { pieceLabel } from '../../src/shared/piece.ts'
import {
  buildDag,
  childOf,
  type Dag,
  fakeWeb,
  pattern,
  sealFiles,
} from '../helpers/fixture.ts'
import {
  carOf,
  fakePieceWeb,
  pieceOf,
  type StoredPiece,
} from '../helpers/pieces.ts'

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
const MAX_PIECE_BYTES = 128 * 1024

/** What the fixture serves about pieces. */
interface PieceFixture {
  /** Every piece the provider holds. */
  held: StoredPiece[]
  /** The network whose index lists each PieceCID. One that is missing is in no index. */
  network: Map<string, string>
  /** PieceCIDs the provider sends with one bit flipped. */
  tampered: string[]
  /** CIDs for which the router lists no gateway. */
  unlisted: Set<string>
  /** Data set metadata on mainnet, by owner address in lowercase. */
  dataSets: Record<string, Record<string, string>>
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

/** The fake router, gateway, piece API, and resolver, over HTTP. */
async function startFixture(
  dags: Dag[],
  names: Record<string, string>,
  pieces: PieceFixture
) {
  let web: ReturnType<typeof fakeWeb> | undefined
  let pieceWeb: ReturnType<typeof fakePieceWeb> | undefined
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
      const isRouting = url.pathname.startsWith('/routing/')
      const isPieceRoute =
        /^\/(get|v1|piece|public)\//.test(url.pathname) ||
        (isRouting &&
          url.searchParams.get('filter-protocols')?.includes('piece-http') ===
            true)
      if (
        isRouting &&
        !isPieceRoute &&
        pieces.unlisted.has(url.pathname.split('/').at(-1) ?? '')
      ) {
        response.writeHead(404, {
          ...headers,
          'content-type': 'application/json',
        })
        response.end(JSON.stringify({ Providers: null }))
        return
      }
      try {
        const answer = isPieceRoute
          ? await (pieceWeb as ReturnType<typeof fakePieceWeb>).fetch(url, {
              method: request.method,
            })
          : await (web as ReturnType<typeof fakeWeb>).fetch(
              isRouting
                ? `${web?.router}${url.pathname}${url.search}`
                : url.href
            )
        answer.headers.forEach((value, key) => {
          headers[key] = value
        })
        response.writeHead(answer.status, headers)
        response.end(
          request.method === 'HEAD'
            ? undefined
            : Buffer.from(await answer.arrayBuffer())
        )
      } catch {
        response.writeHead(500, headers).end('fixture error')
      }
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const index: Record<string, Record<string, string[]>> = {}
  for (const [cid, network] of pieces.network) {
    index[network] ??= {}
    index[network][cid] = [origin]
  }
  web = fakeWeb(dags, { [origin]: {} })
  pieceWeb = fakePieceWeb(pieces.held, {
    providers: { [origin]: {} },
    index,
    tampered: pieces.tampered,
    dataSets: pieces.dataSets,
    api: origin,
    router: origin,
    redirects: 'manual',
  })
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
  const sealed = await sealFiles(owner, {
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
  const envelopeDag = await buildDag(
    { 'encrypted.fee': sealed.envelope },
    { chunk: 64 * 1024, width: 174 }
  )
  const envelopeRoot = await childOf(envelopeDag, 'encrypted.fee')

  // Pieces. The provider holds every one, and the API's index lists all but `unknown`.
  const pieceFolder = await buildDag(
    {
      'README.md': '# Piece folder\n\nRead from a checked piece.\n',
      'notes/deep.txt': 'deep inside the piece\n',
      'clip.webm': clip,
    },
    { chunk: 64 * 1024, width: 174 }
  )
  const pieceSealed = await sealFiles(owner, {
    'vault/piece-notes.md': '# Piece secret\n\nStored as a piece.\n',
  })
  const pieceEnvelopeDag = await buildDag(
    { 'encrypted.fee': pieceSealed.envelope },
    { chunk: 64 * 1024, width: 174 }
  )
  const stored = {
    // A CAR whose root no router lists, written root last as `filecoin put` writes it.
    folder: pieceOf(carOf(pieceFolder, true)),
    // One file, on calibration only.
    file: pieceOf(
      new TextEncoder().encode(
        `A raw piece: one text file, stored without a CAR around it.\n${'line\n'.repeat(40)}`
      )
    ),
    // A CAR whose root has an IPFS origin: the stored website of the other tests.
    indexed: pieceOf(carOf(site)),
    envelope: pieceOf(carOf(pieceEnvelopeDag)),
    tampered: pieceOf(pattern(70_000, 11)),
    large: pieceOf(pattern(MAX_PIECE_BYTES + 1, 13)),
    // In no index: only a link that names the provider finds it.
    unknown: pieceOf(new TextEncoder().encode('not on chain yet\n'.repeat(8))),
  }
  const pieces: PieceFixture = {
    held: Object.values(stored),
    network: new Map(
      Object.entries(stored)
        .filter(([name]) => name !== 'unknown')
        .map(([name, piece]) => [
          piece.cid.toString(),
          name === 'file' ? 'calibration' : 'mainnet',
        ])
    ),
    tampered: [stored.tampered.cid.toString()],
    // The encrypted CAR's root stays listed: a share must not offer the root's origin even then.
    unlisted: new Set([pieceFolder.root.toString()]),
    // The owner's data set records the commitment, so the wallet signs once.
    dataSets: {
      [owner.address.toLowerCase()]: sealed.dataSetMetadata,
    },
  }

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

  const fixture = await startFixture(
    [site, folder, envelopeDag, redirects, brokenRedirects],
    {
      'site.test': `/ipfs/${site.root}`,
      'spa.test': `/ipfs/${redirects.root}`,
      'alias.test': '/ipns/site.test',
      'key.test':
        '/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
    },
    pieces
  )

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
  let previewPid: number | undefined
  let stopped = false

  /** Stop the preview group even if Vitest exits before it can run teardown. */
  function cleanup() {
    if (stopped) return
    stopped = true
    process.off('exit', cleanup)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    try {
      if (previewPid) process.kill(-previewPid)
    } catch (error) {
      // The preview may have exited before it started listening.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    } finally {
      fixture.close()
      // Never leave a build that points at the test gateway ready to deploy.
      rmSync(`${here}.cloudflare/output`, { recursive: true, force: true })
    }
  }

  /** Preserve the default signal action when no other handler owns it. */
  function interrupt(signal: NodeJS.Signals) {
    cleanup()
    if (!process.listenerCount(signal)) process.kill(process.pid, signal)
  }

  process.once('exit', cleanup)
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  try {
    const built = spawnSync('pnpm', ['build'], {
      cwd: here,
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    if (built.error) throw built.error
    if (built.status !== 0) throw new Error('the build failed')
    const preview = spawn(
      'pnpm',
      ['exec', 'vite', 'preview', '--port', String(APP_PORT), '--strictPort'],
      {
        cwd: here,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so stopping it also stops the Vite process that pnpm starts.
        detached: true,
      }
    )
    previewPid = preview.pid
    // A detached child that inherits stderr keeps Turbo waiting after Vitest exits.
    preview.stderr.pipe(process.stderr, { end: false })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('vite preview did not start')),
        60_000
      )
      preview.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      preview.once('exit', (code, signal) => {
        clearTimeout(timer)
        reject(
          new Error(`vite preview exited before startup (${signal ?? code})`)
        )
      })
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

    return cleanup
  } catch (error) {
    cleanup()
    throw error
  }
}
