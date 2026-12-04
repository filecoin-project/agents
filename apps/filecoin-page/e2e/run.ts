/**
 * Browser tests. They build the app against a fake delegated router, a fake
 * trustless gateway, and a fake DNS-over-HTTPS resolver on localhost, serve
 * the build with `vite preview`, which runs the Worker in workerd, and drive
 * Chromium through every kind of content.
 *
 * Run with `pnpm test:e2e`.
 *
 * @see https://playwright.dev/docs/api/class-page
 * @module
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createShare,
  encryptPlan,
  type InnerCarInput,
  type InputSource,
  planInnerCar,
} from '@filecoin-project/encryption'
import { chromium, type Page } from 'playwright'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { dnslinkLabel } from '../src/shared/address.ts'
import {
  buildDag,
  childOf,
  collect,
  type Dag,
  fakeWeb,
  pattern,
} from '../test/helpers/fixture.ts'

const APP_PORT = 4390
const here = new URL('..', import.meta.url).pathname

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

const site = await buildDag({
  'index.html':
    '<!doctype html><title>Stored site</title><link rel="stylesheet" href="/style.css"><h1 id="hello">Hello from Filecoin</h1><script src="app.js"></script>',
  'style.css': 'h1 { color: rgb(1, 2, 3); }',
  'app.js': 'document.body.dataset.ran = "yes"',
  'about/index.html':
    '<!doctype html><title>About</title><p id="about">About page</p>',
})

const folder = await buildDag({
  'README.md':
    '# Fixture folder\n\nSome **bold** text.\n\n```ts\nconst answer: number = 42\n```\n\n![pic](img/pic.svg)\n\nMath: $e^{i\\pi} + 1 = 0$\n\n```mermaid\nflowchart LR\n  A[Browser] --> B[Provider]\n```\n',
  'src/main.ts':
    'export function greet(name: string): string {\n  return `hello ${name}`\n}\n',
  'img/pic.svg': SVG,
  'doc.pdf': tinyPdf(),
  'data.bin': pattern(300_000, 7),
  'clip.mp4': pattern(200_000, 9),
})

/** A folder in memory as the encryption package's input. */
function memoryInput(tree: Record<string, string>): {
  input: InnerCarInput
  source: InputSource
} {
  const encoder = new TextEncoder()
  const paths = Object.keys(tree).sort()
  const name = (paths[0] as string).split('/')[0] as string
  const bytes = (rel: string): Uint8Array =>
    encoder.encode(tree[`${name}/${rel}`] as string)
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

const owner = privateKeyToAccount(generatePrivateKey())
const secret = memoryInput({
  'secret/notes.md': '# Secret notes\n\nOnly for you.\n',
  'secret/index.html':
    '<!doctype html><title>Secret site</title><link rel="stylesheet" href="/style.css"><p id="secret">Decrypted page</p>',
  'secret/style.css': 'p { color: rgb(4, 5, 6); }',
  'secret/src/code.ts': 'export const hidden = true\n',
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

const env = {
  ...process.env,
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
assert.equal(built.status, 0, 'the build failed')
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

const browser = await chromium.launch()
const url = (label: string, rest = '/'): string =>
  `http://${label}.localhost:${APP_PORT}${rest}`
let failed = 0

/**
 * Save screenshots when `E2E_SHOTS` names a directory, for a look at the
 * result: the page as it is, in the dark scheme, and at a phone's width.
 */
async function shot(page: Page, name: string): Promise<void> {
  const directory = process.env.E2E_SHOTS
  if (directory == null) return
  // Past the entrance animation of a screen.
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${directory}/${name}.png` })
  await page.emulateMedia({ colorScheme: 'dark' })
  // Past the color transitions of buttons and badges.
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${directory}/${name}-dark.png` })
  await page.emulateMedia({ colorScheme: 'light' })
  const size = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 800 })
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${directory}/${name}-phone.png` })
  if (size != null) await page.setViewportSize(size)
}

/** Run one scenario in a fresh browser context, so each starts with no service worker. */
async function scenario(
  name: string,
  run: (page: Page) => Promise<void>
): Promise<void> {
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await run(page)
    assert.deepEqual(errors, [], 'the page threw')
    process.stdout.write(`ok    ${name}\n`)
  } catch (error) {
    failed++
    process.stdout.write(
      `FAIL  ${name}
      ${error instanceof Error ? error.message : String(error)}
`
    )
    await page
      .screenshot({ path: `${here}e2e/fail-${name.replace(/\W+/g, '-')}.png` })
      .catch(() => undefined)
  } finally {
    await context.close()
  }
}

await scenario(
  'a folder with index.html renders as a web page',
  async (page) => {
    await page.goto(url(site.root.toString()))
    await page.waitForSelector('#hello')
    assert.equal(await page.title(), 'Stored site')
    await page.waitForFunction(() => document.body.dataset.ran === 'yes')
    const color = await page.evaluate(
      () => getComputedStyle(document.querySelector('h1') as Element).color
    )
    assert.equal(color, 'rgb(1, 2, 3)')
    // A directory URL without a trailing slash redirects, and a second visit needs no shell.
    await page.goto(url(site.root.toString(), '/about'))
    await page.waitForSelector('#about')
    assert.ok(page.url().endsWith('/about/'))
  }
)

await scenario(
  'the apex redirects path links after the home page was visited',
  async (page) => {
    await page.goto(`http://localhost:${APP_PORT}/`)
    // The home page installs a service worker, which must leave these paths to the Worker.
    await page.waitForFunction(() => navigator.serviceWorker.controller != null)
    await page.goto(`http://localhost:${APP_PORT}/ipfs/${site.root}/about/`)
    await page.waitForSelector('#about')
    assert.ok(page.url().startsWith(url(site.root.toString())))
    await page.goto(`http://localhost:${APP_PORT}/ipns/site.test/`)
    await page.waitForSelector('#hello')
    assert.ok(page.url().startsWith(url('site-test')))
  }
)

await scenario('the apex redirects /ipfs/ and /ipns/ paths', async (page) => {
  await page.goto(`http://localhost:${APP_PORT}/ipfs/${site.root}/about/`)
  await page.waitForSelector('#about')
  assert.ok(page.url().startsWith(url(site.root.toString())))
  await page.goto(`http://localhost:${APP_PORT}/ipns/site.test/`)
  await page.waitForSelector('#hello')
  assert.ok(page.url().startsWith(url('site-test')))
})

await scenario(
  'a folder without index.html renders a file tree and viewers',
  async (page) => {
    await page.goto(url(folder.root.toString()))
    await page.waitForSelector('aside file-tree-container')
    // The README opens by default.
    await page.waitForSelector('.prose h1')
    assert.equal(await page.textContent('.prose h1'), 'Fixture folder')
    await page.waitForFunction(
      () =>
        document.querySelector('[data-slot="tree-status"]')?.textContent ===
        '8 items'
    )
    // The README's relative image loads from the folder.
    await page.waitForFunction(() => {
      const image = document.querySelector(
        '.prose img'
      ) as HTMLImageElement | null
      return image != null && image.naturalWidth === 400
    })
    // Math and a Mermaid diagram are drawn as SVG.
    await page.waitForSelector(
      '.prose [data-markdown="math"] svg, .prose math, .prose svg'
    )
    await page.waitForFunction(
      () => document.querySelectorAll('.prose svg').length >= 2
    )
    // Math is set in the font its layout was measured with.
    await page.waitForFunction(() =>
      document.fonts.check('16px "STIX Two Math"')
    )
    // A code block offers Copy and no Download.
    const controls = await page.evaluate(() =>
      [...document.querySelectorAll('.prose button')].map(
        (button) => button.textContent?.trim() ?? ''
      )
    )
    assert.ok(controls.includes('Copy'), 'a code block has Copy')
    assert.ok(!controls.includes('Download'), 'a code block has no Download')
    // The Copy icon sits in the middle of its button.
    const offset = await page.evaluate(() => {
      const button = document.querySelector(
        '.prose button[data-code-action="copy"]'
      ) as HTMLElement
      const icon = getComputedStyle(button, '::before')
      return (
        Number.parseFloat(icon.marginTop) -
        (button.offsetHeight - Number.parseFloat(icon.height)) / 2
      )
    })
    assert.ok(Math.abs(offset) < 0.6, `the Copy icon is centered: ${offset}`)
    // A click on Copy marks the button, which swaps its icon for a check.
    await page.click('.prose button[data-code-action="copy"]')
    await page.waitForSelector('.prose button[data-copied]')
    // The diagram takes its colors from the page, so it follows dark mode.
    await page.evaluate(() =>
      [...document.querySelectorAll('.prose svg')].at(-1)?.scrollIntoView()
    )
    await shot(page, 'readme')
    // Code.
    await page.goto(url(folder.root.toString(), '/src/main.ts'))
    await page.waitForSelector('.view-code')
    await page.waitForFunction(() => {
      const host = document.querySelector('.view-code')?.firstElementChild
      return (
        host?.shadowRoot?.textContent ??
        host?.textContent ??
        ''
      ).includes('greet')
    })
    await shot(page, 'code')
    // Image with zoom.
    await page.goto(url(folder.root.toString(), '/img/pic.svg'))
    await page.waitForSelector('.stage img')
    await page.waitForFunction(
      () => document.querySelector('.zoom-label')?.textContent === '100%'
    )
    await page.click('button[aria-label="Zoom in"]')
    assert.equal(await page.textContent('.zoom-label'), '125%')
    await shot(page, 'image')
    // PDF.
    await page.goto(url(folder.root.toString(), '/doc.pdf'))
    await page.waitForSelector('.pdf-page canvas')
    await shot(page, 'pdf')
    // Video: the player is there, and a range request returns exactly those bytes.
    await page.goto(url(folder.root.toString(), '/clip.mp4'))
    await page.waitForSelector('.view-video')
    const range = await page.evaluate(async () => {
      const response = await fetch('/data.bin', {
        headers: { range: 'bytes=1000-1999' },
      })
      const bytes = new Uint8Array(await response.arrayBuffer())
      return {
        status: response.status,
        length: bytes.length,
        first: bytes[0],
        header: response.headers.get('content-range'),
      }
    })
    assert.deepEqual(range, {
      status: 206,
      length: 1000,
      first: pattern(300_000, 7)[1000],
      header: 'bytes 1000-1999/300000',
    })
    // A file no viewer opens.
    await page.goto(url(folder.root.toString(), '/data.bin'))
    await page.waitForSelector('.view-binary a[download]')
    await shot(page, 'binary')
    // A path that does not exist.
    await page.goto(url(folder.root.toString(), '/missing.txt'))
    await page.waitForSelector('[role="alert"] h1')
    assert.equal(
      await page.textContent('[role="alert"] h1'),
      'Nothing at this path'
    )
    await shot(page, 'error')
  }
)

await scenario(
  'the file browser can show a web page folder under /_fp/browse',
  async (page) => {
    await page.goto(url(site.root.toString(), '/_fp/browse/'))
    await page.waitForSelector('.view-html iframe')
    const frame = page.frameLocator('.view-html iframe')
    await frame.locator('#hello').waitFor()
  }
)

await scenario('a DNSLink name renders its site', async (page) => {
  await page.goto(url(dnslinkLabel('site.test') as string))
  await page.waitForSelector('#hello')
  await page.goto(url(dnslinkLabel('alias.test') as string, '/about/'))
  await page.waitForSelector('#about')
  await page.goto(url(dnslinkLabel('key.test') as string))
  await page.waitForSelector('[role="alert"] h1')
  assert.equal(
    await page.textContent('[role="alert"] h1'),
    'Format not supported'
  )
  await page.goto(url(dnslinkLabel('nothing.test') as string))
  await page.waitForSelector('[role="alert"] h1')
})

await scenario('an open share link decrypts in the browser', async (page) => {
  await page.goto(share.link)
  await page.waitForSelector('[data-trust="encrypted"]')
  // The key left the address bar before any request.
  assert.ok(!page.url().includes('&k='))
  assert.ok(page.url().startsWith(url(envelopeRoot.toString())))
  // The folder has an index.html, so it renders as a page, with its root-relative stylesheet.
  const frame = page.frameLocator('.view-html iframe')
  await frame.locator('#secret').waitFor()
  const color = await frame
    .locator('#secret')
    .evaluate((element) => getComputedStyle(element).color)
  assert.equal(color, 'rgb(4, 5, 6)')
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="tree-status"]')?.textContent ===
      '5 items'
  )
  await shot(page, 'share')
  // No file name reaches the address bar.
  assert.ok(!page.url().includes('secret'))
  // A reload has no key, and says why.
  await page.reload()
  await page.waitForSelector('input[name="access-key"]')
  assert.match(
    (await page.textContent('[data-slot="field-error"]')) ?? '',
    /removed from the address bar/
  )
})

await scenario(
  'a restricted share link asks for its Access key',
  async (page) => {
    await page.goto(restricted.link)
    await page.waitForSelector('input[name="access-key"]')
    await shot(page, 'access-key')
    await page.fill(
      'input[name="access-key"]',
      'fak1_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA'
    )
    await page.click('button[type="submit"]')
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-slot="field-error"]')?.textContent ??
          '') !== ''
    )
    await page.fill('input[name="access-key"]', restricted.accessKey as string)
    await page.click('button[type="submit"]')
    await page.waitForSelector('[data-trust="encrypted"]')
  }
)

await scenario(
  'encrypted content without a link asks for one',
  async (page) => {
    await page.goto(url(envelopeRoot.toString()))
    await page.waitForSelector('input[name="share-link"]')
    await shot(page, 'unlock')
    await page.fill('input[name="share-link"]', share.link)
    await page.click('button[type="submit"]')
    await page.waitForSelector('[data-trust="encrypted"]')
  }
)

await scenario(
  'a folder that holds an envelope asks for its share link',
  async (page) => {
    await page.goto(url(envelopeDag.root.toString()))
    await page.waitForSelector('input[name="share-link"]')
  }
)

await scenario('the file browser fits a phone', async (page) => {
  await page.setViewportSize({ width: 375, height: 812 })
  for (const path of ['/', '/src/main.ts', '/img/pic.svg', '/clip.mp4']) {
    await page.goto(url(folder.root.toString(), path))
    await page.waitForSelector('.view')
    await page.waitForTimeout(500)
    const wider = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
    assert.equal(wider, 0, `${path} is wider than the window`)
    const badge = await page.locator('[data-trust]').boundingBox()
    assert.ok(badge != null && badge.x + badge.width <= 375, `${path} badge`)
  }
})

await scenario(
  'a phone keeps the file sheet open while folders open and close',
  async (page) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(url(folder.root.toString()))
    await page.waitForSelector('.prose h1')
    await page.click('button[aria-label="Files"]')
    const sheet = page.locator('[data-slot="sheet-content"]')
    const tree = sheet.locator('file-tree-container')
    await tree.getByText('src', { exact: true }).click()
    await tree.getByText('main.ts', { exact: true }).waitFor()
    assert.ok(await sheet.isVisible(), 'the sheet closed when a folder opened')
    await tree.getByText('src', { exact: true }).click()
    await tree
      .getByText('main.ts', { exact: true })
      .waitFor({ state: 'hidden' })
    assert.ok(await sheet.isVisible(), 'the sheet closed when a folder closed')
    await tree.getByText('img', { exact: true }).click()
    await tree.getByText('pic.svg', { exact: true }).click()
    // A file closes the sheet and opens in the viewer.
    await sheet.waitFor({ state: 'hidden' })
    await page.waitForSelector('.stage img')
    await shot(page, 'sheet-after')
  }
)

await scenario('the home page opens what is pasted', async (page) => {
  await page.goto(`http://localhost:${APP_PORT}/`)
  await shot(page, 'home')
  // Each example is a link to stored content on this site.
  const examples = await page.evaluate(() =>
    [...document.querySelectorAll('main ul a')].map(
      (link) => (link as HTMLAnchorElement).hostname
    )
  )
  assert.equal(examples.length, 4)
  assert.ok(examples.every((host) => host.endsWith('.localhost')))
  await page.fill('input[name="address"]', `ipfs://${site.root}/about/`)
  await page.click('button[type="submit"]')
  await page.waitForSelector('#about')
})

await browser.close()
process.kill(-(preview.pid as number))
fixture.close()
process.stdout.write(
  `${
    failed === 0
      ? '\nAll browser tests passed'
      : `\n${failed} browser tests failed`
  }\n`
)
process.exit(failed === 0 ? 0 : 1)
