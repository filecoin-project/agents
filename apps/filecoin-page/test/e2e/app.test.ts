/**
 * End-to-end tests. `global-setup.ts` builds the app against fake services
 * and serves it. Each test opens a fresh Chromium profile on the served app
 * and goes through one kind of content: a stored website, a file tree and
 * its viewers, DNSLink names, share links, and pieces.
 *
 * These tests drive whole pages from Node.js with Playwright, because each
 * root CID is its own origin with its own service worker. Vitest Browser
 * Mode runs a test inside one page, so it covers the components in
 * `test/browser` instead.
 *
 * Run with `pnpm test:e2e`.
 *
 * @see https://playwright.dev/docs/api/class-page
 * @module
 */

import { readFile } from 'node:fs/promises'
import { CID } from 'multiformats/cid'
import { type Browser, chromium, type Page } from 'playwright'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, beforeAll, expect, inject, test } from 'vitest'
import { dnslinkLabel } from '../../src/shared/address.ts'
import { pieceLabel } from '../../src/shared/piece.ts'
import { pattern } from '../helpers/fixture.ts'
import { pieceOf } from '../helpers/pieces.ts'

const content = inject('e2e')
const apex = `http://localhost:${content.port}`
const here = new URL('../..', import.meta.url).pathname

/** The URL of a path on a content origin. */
const url = (label: string, rest = '/'): string =>
  `http://${label}.localhost:${content.port}${rest}`

let browser: Browser
beforeAll(async () => {
  browser = await chromium.launch()
})
afterAll(() => browser.close())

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

/**
 * Run one test in a fresh browser context, so each starts with no service
 * worker. A test also fails when its page throws, and a failure leaves a
 * screenshot in `test/e2e/`.
 */
/** Runs in the page: wait for the video's metadata, seek to second 3, and report where it landed. */
const SEEK = async () => {
  const video = document.querySelector('video') as HTMLVideoElement
  if (video.readyState < 1)
    await new Promise((resolve) =>
      video.addEventListener('loadedmetadata', resolve, { once: true })
    )
  const seeked = new Promise((resolve) =>
    video.addEventListener('seeked', resolve, { once: true })
  )
  video.currentTime = 3
  await seeked
  return { time: video.currentTime, width: video.videoWidth }
}

function scenario(name: string, run: (page: Page) => Promise<void>): void {
  test(name, async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      await run(page)
      expect(errors, 'the page threw').toStrictEqual([])
    } catch (error) {
      await page
        .screenshot({
          path: `${here}test/e2e/fail-${name.replace(/\W+/g, '-')}.png`,
        })
        .catch(() => undefined)
      throw error
    } finally {
      await context.close()
    }
  })
}

scenario('a folder with index.html renders as a web page', async (page) => {
  await page.goto(url(content.site))
  await page.waitForSelector('#hello')
  expect(await page.title()).toBe('Stored site')
  await page.waitForFunction(() => document.body.dataset.ran === 'yes')
  const color = await page.evaluate(
    () => getComputedStyle(document.querySelector('h1') as Element).color
  )
  expect(color).toBe('rgb(1, 2, 3)')
  // A directory URL without a trailing slash redirects, and a second visit needs no shell.
  await page.goto(url(content.site, '/about'))
  await page.waitForSelector('#about')
  expect(page.url().endsWith('/about/')).toBeTruthy()
  // A folder named like a file is still a folder, with or without the slash.
  await page.goto(url(content.site, '/three.js/'))
  await page.waitForSelector('#three')
  await page.goto(url(content.site, '/three.js'))
  await page.waitForSelector('#three')
  expect(page.url().endsWith('/three.js/')).toBeTruthy()
})

scenario(
  'the apex redirects path links after the home page was visited',
  async (page) => {
    await page.goto(`${apex}/`)
    // The home page installs a service worker, which must leave these paths to the Worker.
    await page.waitForFunction(() => navigator.serviceWorker.controller != null)
    await page.goto(`${apex}/ipfs/${content.site}/about/`)
    await page.waitForSelector('#about')
    expect(page.url().startsWith(url(content.site))).toBeTruthy()
    await page.goto(`${apex}/ipns/site.test/`)
    await page.waitForSelector('#hello')
    expect(page.url().startsWith(url('site-test'))).toBeTruthy()
  }
)

scenario('the apex redirects /ipfs/ and /ipns/ paths', async (page) => {
  await page.goto(`${apex}/ipfs/${content.site}/about/`)
  await page.waitForSelector('#about')
  expect(page.url().startsWith(url(content.site))).toBeTruthy()
  await page.goto(`${apex}/ipns/site.test/`)
  await page.waitForSelector('#hello')
  expect(page.url().startsWith(url('site-test'))).toBeTruthy()
})

scenario(
  'a folder without index.html renders a file tree and viewers',
  async (page) => {
    await page.goto(url(content.folder))
    await page.waitForSelector('aside file-tree-container')
    // The README opens by default.
    await page.waitForSelector('.prose h1')
    expect(await page.textContent('.prose h1')).toBe('Fixture folder')
    await page.waitForFunction(
      () =>
        document.querySelector('[data-slot="tree-status"]')?.textContent ===
        '9 items'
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
    expect(controls.includes('Copy'), 'a code block has Copy').toBeTruthy()
    expect(
      !controls.includes('Download'),
      'a code block has no Download'
    ).toBeTruthy()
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
    expect(
      Math.abs(offset) < 0.6,
      `the Copy icon is centered: ${offset}`
    ).toBeTruthy()
    // A click on Copy marks the button, which swaps its icon for a check.
    await page.click('.prose button[data-code-action="copy"]')
    await page.waitForSelector('.prose button[data-copied]')
    // The diagram takes its colors from the page, so it follows dark mode.
    await page.evaluate(() =>
      [...document.querySelectorAll('.prose svg')].at(-1)?.scrollIntoView()
    )
    await shot(page, 'readme')
    // Code.
    await page.goto(url(content.folder, '/src/main.ts'))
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
    await page.goto(url(content.folder, '/img/pic.svg'))
    await page.waitForSelector('.stage img')
    await page.waitForFunction(
      () => document.querySelector('.zoom-label')?.textContent === '100%'
    )
    await page.click('button[aria-label="Zoom in"]')
    expect(await page.textContent('.zoom-label')).toBe('125%')
    await shot(page, 'image')
    // PDF.
    await page.goto(url(content.folder, '/doc.pdf'))
    await page.waitForSelector('.pdf-page canvas')
    await shot(page, 'pdf')
    // Video: the player is there, and a range request returns exactly those bytes.
    await page.goto(url(content.folder, '/clip.webm'))
    await page.waitForSelector('.view-video video')
    // The clip decodes, and a seek lands where it was sent.
    const played = await page.evaluate(SEEK)
    expect(played.width).toBe(64)
    expect(played.time).toBeCloseTo(3, 1)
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
    expect(range).toStrictEqual({
      status: 206,
      length: 1000,
      first: pattern(300_000, 7)[1000],
      header: 'bytes 1000-1999/300000',
    })
    // A file no viewer opens.
    await page.goto(url(content.folder, '/data.bin'))
    await page.waitForSelector('.view-binary a[href*="download=true"]')
    await shot(page, 'binary')
    // The button saves the file's bytes, not the viewer's page.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('.view-binary a[href*="download=true"]'),
    ])
    expect(download.suggestedFilename()).toBe('data.bin')
    const saved = await readFile(await download.path())
    expect(saved.equals(pattern(300_000, 7))).toBeTruthy()
    // A link to a section of a Markdown file keeps the file open.
    await page.goto(url(content.folder, '/guide.md'))
    await page.getByText('Jump to the section').click()
    await page.waitForFunction(() => location.hash === '#the-section')
    expect(new URL(page.url()).pathname).toBe('/guide.md')
    expect(await page.textContent('.prose h1')).toBe('Guide')
    // Back and Forward stay on the file too, and Forward returns to the section.
    await page.goBack()
    await page.goForward()
    await page.waitForTimeout(200)
    expect(new URL(page.url()).pathname).toBe('/guide.md')
    expect(new URL(page.url()).hash).toBe('#the-section')
    expect(await page.textContent('.prose h1')).toBe('Guide')
    // A link straight to a section keeps its fragment.
    await page.goto(url(content.folder, '/README.md'))
    await page.goto(url(content.folder, '/guide.md#the-section'))
    await page.waitForSelector('.prose h1')
    await page.waitForTimeout(200)
    expect(new URL(page.url()).hash).toBe('#the-section')
    // A path that does not exist.
    await page.goto(url(content.folder, '/missing.txt'))
    await page.waitForSelector('[role="alert"] h1')
    expect(await page.textContent('[role="alert"] h1')).toBe(
      'Nothing at this path'
    )
    await shot(page, 'error')
    // A retry cannot find a missing path, so the error leads to the root.
    // The root is asked whether it is a share. "No" is an answer, so it logs no 404 in the console.
    const probe = page.waitForResponse((response) =>
      response.url().includes('guess=1')
    )
    await page.getByRole('button', { name: 'Open the root' }).click()
    await page.waitForURL(url(content.folder, '/'))
    expect((await probe).status()).toBe(200)
  }
)

scenario(
  'a download link opened in a new browser saves the file',
  async (page) => {
    // No service worker yet: the server answers with the shell, which asks the worker for the file.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.goto(
        url(content.folder, '/data.bin?download=true&filename=data.bin')
      ),
    ])
    expect(download.suggestedFilename()).toBe('data.bin')
    const saved = await readFile(await download.path())
    expect(saved.equals(pattern(300_000, 7))).toBeTruthy()
    await page.waitForSelector('.view-binary')
  }
)

scenario(
  'the download link of an encrypted file works in a new browser',
  async (page) => {
    // The unlock screen's own link, opened where no service worker runs yet.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.goto(
        url(content.envelope, '/?download=true&filename=encrypted.fee')
      ),
    ])
    expect(download.suggestedFilename()).toBe('encrypted.fee')
    await page.waitForSelector('input[name="share-link"]')
  }
)

scenario(
  'the file browser can show a web page folder under /_fp/browse',
  async (page) => {
    await page.goto(url(content.site, '/_fp/browse/'))
    await page.waitForSelector('.view-html iframe')
    const frame = page.frameLocator('.view-html iframe')
    await frame.locator('#hello').waitFor()
    // A missing path under the file browser leads back to the file browser's root.
    await page.goto(url(content.site, '/_fp/browse/missing.txt'))
    await page.getByRole('button', { name: 'Open the root' }).click()
    await page.waitForURL(url(content.site, '/_fp/browse/'))
    await page.waitForSelector('.view-html iframe')
  }
)

scenario('a DNSLink name renders its site', async (page) => {
  await page.goto(url(dnslinkLabel('site.test') as string))
  await page.waitForSelector('#hello')
  await page.goto(url(dnslinkLabel('alias.test') as string, '/about/'))
  await page.waitForSelector('#about')
  await page.goto(url(dnslinkLabel('key.test') as string))
  await page.waitForSelector('[role="alert"] h1')
  expect(await page.textContent('[role="alert"] h1')).toBe(
    'Format not supported'
  )
  await page.goto(url(dnslinkLabel('nothing.test') as string))
  await page.waitForSelector('[role="alert"] h1')
})

/** Runs in the page: what the service worker's stat endpoint says about a path, with a query for the page's address. */
const STAT = async ([path, search]: [string, string]) => {
  const query = new URLSearchParams({ path, search })
  return (await (await fetch(`/_fp/api/stat?${query}`)).json()) as unknown
}

scenario('_redirects serves a single-page app', async (page) => {
  // A first visit: the server answers with the shell, and the worker then serves the app's page.
  await page.goto(url(content.redirects, '/app/settings?tab=2'))
  await page.waitForSelector('#spa[data-route]')
  expect(await page.title()).toBe('App')
  expect(await page.getAttribute('#spa', 'data-route')).toBe(
    '/app/settings?tab=2'
  )
  // With the worker in control, the rewrite answers at once, with a 200.
  const answer = await page.goto(url(content.redirects, '/users/42/'))
  expect(answer?.status()).toBe(200)
  await page.waitForSelector('#spa[data-route="/users/42/"]')
  // A file that exists is served as it is, and the rules never see it.
  const svg = await page.evaluate(async () => {
    const response = await fetch('/photo.svg')
    return [response.status, response.headers.get('content-type')]
  })
  expect(svg).toStrictEqual([200, 'image/svg+xml; charset=utf-8'])
  // An image that exists opens in the viewer, and no rule sees it.
  await page.goto(url(content.redirects, '/photo.svg'))
  await page.waitForSelector('.view-image img')
  // A missing name that says image still gets the app's page.
  await page.goto(url(content.redirects, '/missing.png'))
  await page.waitForSelector('#spa[data-route="/missing.png"]')
  // A DNSLink name applies the rules of the root it points at.
  await page.goto(url(dnslinkLabel('spa.test') as string, '/deep/link'))
  await page.waitForSelector('#spa[data-route="/deep/link"]')
})

scenario(
  '_redirects redirects, rewrites, and serves error pages',
  async (page) => {
    // A first visit: the shell follows the redirect, and keeps the fragment as HTTP does.
    await page.goto(url(content.redirects, '/old/page?ref=1#heading'))
    await page.waitForSelector('#new')
    expect(page.url()).toBe(url(content.redirects, '/new/?ref=1#heading'))
    await page.goto(url(content.redirects, '/posts/7'))
    await page.waitForSelector('#new')
    expect(page.url()).toBe(url(content.redirects, '/new/?post=7'))
    // A redirect to an ipfs:// URL goes through the apex to the CID's origin.
    await page.goto(url(content.redirects, '/elsewhere'))
    await page.waitForSelector('#about')
    expect(page.url()).toBe(url(content.site, '/about/'))
    // A rewrite to an image opens it in the viewer at the requested address.
    await page.goto(url(content.redirects, '/pic/1'))
    await page.waitForSelector('.view-image img')
    expect(page.url()).toBe(url(content.redirects, '/pic/1'))
    const image = await page.evaluate(async () => {
      const response = await fetch('/pic/1')
      return [response.status, response.headers.get('content-type')]
    })
    expect(image).toStrictEqual([200, 'image/svg+xml; charset=utf-8'])
    // A 404 rule serves the site's own page with its status, also for HEAD.
    const missing = await page.goto(url(content.redirects, '/private/x'))
    await page.waitForSelector('#custom-404')
    expect(missing?.status()).toBe(404)
    const statuses = await page.evaluate(async () => [
      (await fetch('/private/y', { method: 'HEAD' })).status,
      (await fetch('/gone')).status,
    ])
    expect(statuses).toStrictEqual([404, 410])
    // A redirect out of the site keeps the request's query.
    expect(
      await page.evaluate(STAT, ['/away', '?q=1'] as [string, string])
    ).toStrictEqual({
      redirect: 'https://example.net/landing?q=1',
    })
  }
)

scenario(
  'a 404 rule answers a missing image path before the rules are read',
  async (page) => {
    // The home page exists, so the worker has not read the rules yet.
    await page.goto(url(content.redirects, '/'))
    await page.waitForSelector('#spa[data-route]')
    const missing = await page.goto(url(content.redirects, '/private/hero.png'))
    await page.waitForSelector('#custom-404')
    expect(missing?.status()).toBe(404)
  }
)

scenario('a broken _redirects file shows what is wrong', async (page) => {
  // Paths that exist are served as usual.
  await page.goto(url(content.brokenRedirects, '/'))
  await page.waitForSelector('#broken-home')
  const broken = await page.goto(url(content.brokenRedirects, '/missing'))
  expect(broken?.status()).toBe(500)
  await page.waitForSelector('[role="alert"] h1')
  expect(await page.textContent('[role="alert"] h1')).toBe(
    'This site has a broken _redirects file'
  )
  expect(await page.textContent('[role="alert"]')).toContain(
    'Line 2: status 999 is not allowed'
  )
  await shot(page, 'broken-redirects')
  const status = await page.evaluate(
    async () => (await fetch('/missing.css')).status
  )
  expect(status).toBe(500)
  await page.getByRole('button', { name: 'Open the root' }).click()
  await page.waitForSelector('#broken-home')
})

scenario('an open share link decrypts in the browser', async (page) => {
  await page.goto(content.shareLink)
  await page.waitForSelector('[data-trust="encrypted"]')
  // The key left the address bar before any request.
  expect(!page.url().includes('&k=')).toBeTruthy()
  expect(page.url().startsWith(url(content.envelope))).toBeTruthy()
  // A share opens at a path the shell always answers, whatever the root holds.
  expect(new URL(page.url()).pathname).toBe('/_fp/share')
  // The folder has an index.html, so it renders as a page, with its root-relative stylesheet.
  const frame = page.frameLocator('.view-html iframe')
  await frame.locator('#secret').waitFor()
  const color = await frame
    .locator('#secret')
    .evaluate((element) => getComputedStyle(element).color)
  expect(color).toBe('rgb(4, 5, 6)')
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="tree-status"]')?.textContent ===
      '11 items'
  )
  await shot(page, 'share')
  // A decrypted page runs no script, so it cannot reach the viewer around it.
  expect(await page.title()).not.toBe('scripted')
  // A root-relative link stays inside the share, and the next page finds its stylesheet.
  await frame.locator('#more').click()
  await frame.locator('#more-page').waitFor()
  expect(
    await frame
      .locator('#more-page')
      .evaluate((element) => getComputedStyle(element).color)
  ).toBe('rgb(4, 5, 6)')
  // The link had no trailing slash. The folder's URL gets one, so a relative image loads.
  expect(
    await frame
      .locator('#dot')
      .evaluate((element) => (element as HTMLImageElement).naturalWidth)
  ).toBe(7)
  // The share's `_redirects` applies inside the share, and a rule that leaves it is a 404.
  const shared = await page.evaluate(async () => {
    const frame = document.querySelector('.view-html iframe')
    const base = new URL(
      (frame as HTMLIFrameElement).src,
      location.href
    ).pathname.replace(/^(\/_fp\/enc\/[^/]+\/[^/]+\/).*$/, '$1')
    const moved = await fetch(`${base}old`)
    const missing = await fetch(`${base}nowhere`)
    const away = await fetch(`${base}away`)
    // A target that climbs out of the share once the browser resolves its dots.
    const climbed = await fetch(`${base}escape/x`)
    // A folder without an index.html exists, so no rule answers for it.
    const folder = await fetch(`${base}src/`)
    return {
      moved: [moved.status, new URL(moved.url).pathname.endsWith('/more/')],
      missing: [missing.status, (await missing.text()).includes('share-404')],
      away: away.status,
      escape: climbed.status,
      folder: [folder.status, (await folder.text()).includes('share-404')],
    }
  })
  expect(shared).toStrictEqual({
    moved: [200, true],
    missing: [404, true],
    away: 404,
    escape: 404,
    folder: [404, false],
  })
  // No file name reaches the address bar.
  expect(!page.url().includes('secret')).toBeTruthy()
  // A decrypted video plays, and a seek reads the range it needs through the page.
  await page.getByText('clip.webm', { exact: true }).click()
  await page.waitForSelector('.view-video video')
  const played = await page.evaluate(SEEK)
  expect(played.width).toBe(64)
  expect(played.time).toBeCloseTo(3, 1)
  // The Download button saves the decrypted file.
  await page.getByText('notes.md', { exact: true }).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('a[href*="download=true"]'),
  ])
  expect(download.suggestedFilename()).toBe('notes.md')
  const saved = await readFile(await download.path())
  expect(saved.toString()).toBe('# Secret notes\n\nOnly for you.\n')
  // A reload has no key, and says why.
  await page.reload()
  await page.waitForSelector('input[name="access-key"]')
  expect((await page.textContent('[data-slot="field-error"]')) ?? '').toMatch(
    /removed from the address bar/
  )
})

scenario('a restricted share link asks for its Access key', async (page) => {
  await page.goto(content.restrictedLink)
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
  await page.fill('input[name="access-key"]', content.accessKey)
  await page.click('button[type="submit"]')
  await page.waitForSelector('[data-trust="encrypted"]')
})

scenario('encrypted content without a link asks for one', async (page) => {
  await page.goto(url(content.envelope))
  await page.waitForSelector('input[name="share-link"]')
  await shot(page, 'unlock')
  // The envelope itself can be saved without the link.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('a[href*="download=true"]'),
  ])
  expect(download.suggestedFilename()).toBe('encrypted.fee')
  expect((await readFile(await download.path())).length).toBeGreaterThan(0)
  await page.fill('input[name="share-link"]', content.shareLink)
  await page.click('button[type="submit"]')
  await page.waitForSelector('[data-trust="encrypted"]')
})

scenario(
  'a folder that holds an envelope asks for its share link',
  async (page) => {
    await page.goto(url(content.envelopeFolder))
    await page.waitForSelector('input[name="share-link"]')
  }
)

/**
 * Give the page a wallet that announces itself with EIP-6963 and signs in
 * Node.js with `key`.
 *
 * @returns How many signatures the wallet gave.
 */
async function withWallet(
  page: Page,
  key: `0x${string}`,
  options: { lateMs?: number } = {}
): Promise<{ signed: () => number }> {
  const account = privateKeyToAccount(key)
  let signed = 0
  await page.exposeFunction('fpTestSign', async (json: string) => {
    signed++
    const { types, ...rest } = JSON.parse(json) as {
      types: Record<string, unknown>
      domain: Record<string, unknown>
      primaryType: string
      message: Record<string, unknown>
    }
    const { EIP712Domain: _, ...own } = types
    return await account.signTypedData({ ...rest, types: own } as never)
  })
  await page.addInitScript(
    ([address, lateMs]) => {
      const provider = {
        request: async ({
          method,
          params,
        }: {
          method: string
          params?: unknown[]
        }) => {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts')
            return [address]
          if (method === 'eth_chainId') return '0x13a'
          if (method === 'eth_signTypedData_v4')
            return await (
              window as unknown as {
                fpTestSign: (json: string) => Promise<string>
              }
            ).fpTestSign(String(params?.[1]))
          throw Object.assign(new Error(`unsupported ${method}`), {
            code: 4200,
          })
        },
      }
      const announce = () =>
        window.dispatchEvent(
          new CustomEvent('eip6963:announceProvider', {
            detail: Object.freeze({
              info: {
                uuid: 'test-wallet',
                name: 'Test Wallet',
                icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
                rdns: 'test.wallet',
              },
              provider,
            }),
          })
        )
      const start = () => {
        window.addEventListener('eip6963:requestProvider', announce)
        announce()
      }
      // A wallet that loads late announces itself once it is there, as EIP-6963 has it.
      if (lateMs > 0) setTimeout(start, lateMs)
      else window.addEventListener('eip6963:requestProvider', announce)
    },
    [account.address, options.lateMs ?? 0] as const
  )
  return { signed: () => signed }
}

scenario('the owner opens an upload with a wallet', async (page) => {
  const wallet = await withWallet(page, content.ownerKey)
  await page.goto(url(content.envelope))
  await page.waitForSelector('input[name="share-link"]')
  await page.click('[data-open-with-wallet]')
  // The wallet signs only on the apex.
  await page.waitForSelector('[data-wallet="test.wallet"]')
  expect(new URL(page.url()).host).toBe(`localhost:${content.port}`)
  expect(new URL(page.url()).pathname).toBe(`/unlock/${content.envelope}`)
  await shot(page, 'unlock-wallet')
  await page.click('[data-wallet="test.wallet"]')
  await page.waitForSelector('[data-trust="encrypted"]')
  // One signature, checked against the commitment the owner's data set records, and none for the share link.
  expect(wallet.signed()).toBe(1)
  expect(page.url().startsWith(url(content.envelope))).toBeTruthy()
  expect(new URL(page.url()).pathname).toBe('/_fp/share')
  expect(!page.url().includes('&k=')).toBeTruthy()
  await page.frameLocator('.view-html iframe').locator('#secret').waitFor()
})

scenario('the apex is where a wallet signs', async (page) => {
  const response = await page.goto(`${apex}/unlock/${content.envelope}`)
  // A content origin that opened the apex keeps no handle on it.
  expect(response?.headers()['cross-origin-opener-policy']).toBe('same-origin')
  // No page can frame it and disguise the click that starts a signature.
  expect(response?.headers()['content-security-policy']).toContain(
    "frame-ancestors 'none'"
  )
  // Without a wallet the page says what to do.
  await page.waitForSelector('[data-no-wallet]')
})

scenario('a wallet that loads late still appears', async (page) => {
  await withWallet(page, content.ownerKey, { lateMs: 1500 })
  await page.goto(`${apex}/unlock/${content.envelope}`)
  await page.waitForSelector('[data-no-wallet]')
  await page.waitForSelector('[data-wallet="test.wallet"]')
})

scenario('a wallet opens only an envelope stored alone', async (page) => {
  const wallet = await withWallet(page, content.ownerKey)
  await page.goto(`${apex}/unlock/${content.mixedFolder}`)
  await page.waitForSelector('[data-unlock="failed"]')
  expect(await page.textContent('[data-slot="field-error"]')).toMatch(
    /other files/
  )
  expect(wallet.signed()).toBe(0)
})

scenario('another account does not open the upload', async (page) => {
  const wallet = await withWallet(page, generatePrivateKey())
  await page.goto(`${apex}/unlock/${content.envelopeFolder}`)
  await page.click('[data-wallet="test.wallet"]')
  await page.waitForSelector('[data-slot="field-error"]')
  expect(await page.textContent('[data-slot="field-error"]')).toMatch(
    /belongs to/
  )
  expect(wallet.signed()).toBe(0)
})

scenario('the file browser fits a phone', async (page) => {
  await page.setViewportSize({ width: 375, height: 812 })
  for (const path of ['/', '/src/main.ts', '/img/pic.svg', '/clip.webm']) {
    await page.goto(url(content.folder, path))
    await page.waitForSelector('.view')
    await page.waitForTimeout(500)
    const wider = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
    expect(wider, `${path} is wider than the window`).toBe(0)
    const badge = await page.locator('[data-trust]').boundingBox()
    expect(
      badge != null && badge.x + badge.width <= 375,
      `${path} badge`
    ).toBeTruthy()
  }
  // The narrowest phones keep the root on one line and still show the open file's name.
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(url(content.folder, '/src/main.ts'))
  await page.waitForSelector('.view')
  const crumbs = page.locator('nav[aria-label="Path"] li')
  const rootBox = await crumbs.first().boundingBox()
  const fileBox = await crumbs.last().boundingBox()
  expect(rootBox != null && rootBox.height < 30, 'root wraps').toBeTruthy()
  expect(fileBox != null && fileBox.width >= 40, 'file hidden').toBeTruthy()
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
  ).toBe(0)
})

scenario(
  'a phone keeps the file sheet open while folders open and close',
  async (page) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(url(content.folder))
    await page.waitForSelector('.prose h1')
    await page.click('button[aria-label="Files"]')
    const sheet = page.locator('[data-slot="sheet-content"]')
    const tree = sheet.locator('file-tree-container')
    await tree.getByText('src', { exact: true }).click()
    await tree.getByText('main.ts', { exact: true }).waitFor()
    expect(
      await sheet.isVisible(),
      'the sheet closed when a folder opened'
    ).toBeTruthy()
    await tree.getByText('src', { exact: true }).click()
    await tree
      .getByText('main.ts', { exact: true })
      .waitFor({ state: 'hidden' })
    expect(
      await sheet.isVisible(),
      'the sheet closed when a folder closed'
    ).toBeTruthy()
    await tree.getByText('img', { exact: true }).click()
    await tree.getByText('pic.svg', { exact: true }).click()
    // A file closes the sheet and opens in the viewer.
    await sheet.waitFor({ state: 'hidden' })
    await page.waitForSelector('.stage img')
    await shot(page, 'sheet-after')
  }
)

scenario('the home page opens what is pasted', async (page) => {
  await page.goto(`${apex}/`)
  await shot(page, 'home')
  // Each example is a link to stored content on this site.
  await page.waitForSelector('main ul a')
  const examples = await page.evaluate(() =>
    [...document.querySelectorAll('main ul a')].map(
      (link) => (link as HTMLAnchorElement).hostname
    )
  )
  expect(examples.length).toBe(4)
  expect(examples.every((host) => host.endsWith('.localhost'))).toBeTruthy()
  await page.fill('input[name="address"]', `ipfs://${content.site}/about/`)
  await page.click('button[type="submit"]')
  await page.waitForSelector('#about')
})

scenario('the help page explains the gateway', async (page) => {
  await page.goto(`${apex}/`)
  // The header of every screen links to it.
  await page.click('[data-help-link]')
  await page.waitForSelector('h1:has-text("What filecoin.page can do")')
  expect(new URL(page.url()).pathname).toBe('/help')
  expect(await page.title()).toBe('Help · filecoin.page')
  await shot(page, 'help')
  await page.locator('#redirects').scrollIntoViewIfNeeded()
  await shot(page, 'help-redirects')
  // Each entry of the contents names a section of the page.
  const missing = await page.evaluate(() =>
    [...document.querySelectorAll('nav[aria-label="On this page"] a')]
      .map((link) => (link as HTMLAnchorElement).hash.slice(1))
      .filter((id) => document.getElementById(id) == null)
  )
  expect(missing).toStrictEqual([])
  await page.click('nav[aria-label="On this page"] a[href="#pieces"]')
  await page.waitForSelector('a[href="#pieces"][aria-current="location"]')
  // At a phone's width the contents are a menu, and its button names the open section.
  const size = page.viewportSize()
  await page.setViewportSize({ width: 390, height: 800 })
  await page.click('[data-contents-menu]')
  await page.click('[role="menuitem"][href="#shares"]')
  await page.waitForSelector(
    '[data-contents-menu]:has-text("Encrypted shares")'
  )
  expect(new URL(page.url()).hash).toBe('#shares')
  if (size != null) await page.setViewportSize(size)
  // The examples are links to stored content on this site.
  const examples = await page.evaluate(() =>
    [...document.querySelectorAll('[data-try]')].map(
      (link) => (link as HTMLAnchorElement).hostname
    )
  )
  expect(examples.length).toBeGreaterThan(3)
  expect(examples.every((host) => host.endsWith('.localhost'))).toBeTruthy()
  // A direct visit opens the page too, at the section the link names.
  const fresh = await page.context().newPage()
  await fresh.goto(`${apex}/help#shares`)
  await fresh.waitForFunction(() => {
    const top = document.getElementById('shares')?.getBoundingClientRect().top
    return top != null && top >= 0 && top < 200
  })
  await fresh.close()
  // On a content origin the path belongs to the stored content, and the menu links to the apex.
  await page.goto(url(content.site, '/_fp/browse/'))
  await page.click('[data-trust="verified"]')
  const link = await page.getAttribute('[data-trust-help]', 'href')
  expect(link).toBe(`${apex}/help#verification`)
})

/** The URL of a path on a piece's origin. */
const piece = (name: keyof typeof content.pieces, rest = '/'): string =>
  url(content.pieces[name].label, rest)

/** Wait for an error screen and return its title. */
async function errorTitle(page: Page): Promise<string | null> {
  await page.waitForSelector('[role="alert"] h1')
  return await page.textContent('[role="alert"] h1')
}

/** Wait until the code viewer shows some text. */
const showsCode = (page: Page, text: string): Promise<unknown> =>
  page.waitForFunction((wanted) => {
    const host = document.querySelector('.view-code')?.firstElementChild
    return (host?.shadowRoot?.textContent ?? host?.textContent ?? '').includes(
      wanted
    )
  }, text)

scenario('a CAR piece opens from the checked piece', async (page) => {
  await page.goto(piece('folder'))
  await page.waitForSelector('[data-trust="verified"]')
  // No router lists the CAR's root, so the piece keeps its own origin.
  expect(page.url()).toBe(piece('folder'))
  // The badge opens the details: how it was checked, the CIDs, and the provider.
  await page.click('[data-trust="verified"]')
  await page.waitForSelector('[data-trust-providers]')
  expect(await page.textContent('[data-trust-how]')).toContain(
    'checked against its PieceCID'
  )
  expect(await page.textContent('[data-trust-providers]')).toContain(
    new URL(content.provider).host
  )
  expect(
    await page
      .locator('[data-copy]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-copy')))
  ).toStrictEqual(['PieceCID', 'Root CID'])
  // A row copies its whole value, not the shortened one on screen.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.click('[data-copy="PieceCID"]')
  await page.waitForSelector('[data-copy="PieceCID"] [aria-label="Copied"]')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    content.pieces.folder.cid
  )
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () => document.querySelector('.prose h1')?.textContent === 'Piece folder'
  )
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="tree-status"]')?.textContent ===
      '4 items'
  )
  await shot(page, 'piece')
  // The stat names the CAR's root, and a path inside it opens its viewer.
  const root = await page.evaluate(async () => {
    const response = await fetch('/_fp/api/stat?path=%2F')
    return ((await response.json()) as { stat: { cid: string } }).stat.cid
  })
  expect(root).toBe(content.pieceFolderRoot)
  await page.goto(piece('folder', '/notes/deep.txt'))
  await showsCode(page, 'deep inside the piece')
  // A seek reads a range of the checked copy.
  await page.goto(piece('folder', '/clip.webm'))
  await page.waitForSelector('.view-video video')
  const played = await page.evaluate(SEEK)
  expect(played.width).toBe(64)
  expect(played.time).toBeCloseTo(3, 1)
  const range = await page.evaluate(async () => {
    const response = await fetch('/clip.webm', {
      headers: { range: 'bytes=100-299' },
    })
    return {
      status: response.status,
      length: (await response.arrayBuffer()).byteLength,
    }
  })
  expect(range).toStrictEqual({ status: 206, length: 200 })
  // The download menu of a file offers the checked piece itself, as the CAR it is.
  await page.click('[data-download-menu]')
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('[data-download-piece]'),
  ])
  expect(download.suggestedFilename()).toBe(`${content.pieces.folder.cid}.car`)
  const saved = await readFile(await download.path())
  expect(pieceOf(new Uint8Array(saved)).cid.toString()).toBe(
    content.pieces.folder.cid
  )
})

scenario('a piece that is one file opens in its viewer', async (page) => {
  // The piece is on calibration only: mainnet is asked first and has no copy.
  await page.goto(piece('file'))
  await showsCode(page, 'A raw piece: one text file')
  await page.waitForSelector('[data-trust="verified"]')
  const head = await page.evaluate(async () => {
    const response = await fetch('/', { headers: { range: 'bytes=2-6' } })
    return {
      status: response.status,
      text: await response.text(),
      type: response.headers.get('content-type'),
    }
  })
  expect(head).toStrictEqual({
    status: 206,
    text: 'raw p',
    type: 'text/plain; charset=utf-8',
  })
  // A file has no paths under it.
  await page.goto(piece('file', '/nothing'))
  expect(await errorTitle(page)).toBe('Nothing at this path')
})

scenario(
  'a CAR piece with an indexed root stays on the piece origin',
  async (page) => {
    await page.goto(piece('indexed', '/about/?network=mainnet'))
    await page.waitForSelector('#about')
    // The root is only named by the CAR, so the page does not leave the checked piece for it.
    expect(page.url()).toBe(piece('indexed', '/about/?network=mainnet'))
    const listed = (path: string) =>
      page.evaluate(
        async (at) => ((await (await fetch(at)).json()) as object) ?? {},
        path
      )
    // The checked piece says that its root has an origin of its own.
    expect(await listed('/_fp/api/providers?root')).toStrictEqual({
      providers: [{ origin: content.provider }],
      rootListed: true,
    })
    // Only a page that asks about the root has it sent to the routers.
    expect(await listed('/_fp/api/providers')).toStrictEqual({
      providers: [{ origin: content.provider }],
    })
    await page.goto(piece('folder'))
    await page.waitForSelector('[data-trust="verified"]')
    expect(await listed('/_fp/api/providers?root')).toStrictEqual({
      providers: [{ origin: content.provider }],
    })
    await page.click('[data-trust="verified"]')
    await page.waitForSelector('[data-trust-providers]')
    expect(await page.locator('[data-trust-root]').count()).toBe(0)
  }
)

scenario('a share link opens an encrypted piece', async (page) => {
  await page.goto(piece('envelope', `/_fp/share${content.pieceShareFragment}`))
  await page.waitForSelector('[data-trust="encrypted"]')
  expect(page.url().includes('&k=')).toBe(false)
  expect(page.url().startsWith(piece('envelope'))).toBeTruthy()
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="tree-status"]')?.textContent ===
      '1 item'
  )
  // The routers list this root, and the unlocked share still offers no way out to it.
  const asked: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/_fp/api/providers')) asked.push(request.url())
  })
  await page.click('[data-trust="encrypted"]')
  await page.waitForSelector('[data-trust-providers]')
  await page.waitForTimeout(300)
  // The share's page does not ask about the root, so the root reaches no router.
  expect(asked).toStrictEqual([piece('envelope', '/_fp/api/providers')])
  expect(await page.locator('[data-trust-root]').count()).toBe(0)
  await page.keyboard.press('Escape')
  // Without its link the piece asks for one.
  await page.goto(piece('envelope'))
  await page.waitForSelector('input[name="share-link"]')
})

scenario('a piece that fails its check shows nothing', async (page) => {
  await page.goto(piece('tampered'))
  expect(await errorTitle(page)).toBe('Piece failed verification')
  const kept = await page.evaluate(async () => {
    const cache = await caches.open('fp-piece-v1')
    return (await cache.keys()).length
  })
  expect(kept).toBe(0)
})

scenario(
  'a piece over the size limit gets the unverified provider link',
  async (page) => {
    await page.goto(piece('large'))
    expect(await errorTitle(page)).toBe('Piece too large to verify here')
    const link = await page.getAttribute('[role="alert"] a', 'href')
    expect(link).toBe(`${content.provider}/public/${content.pieces.large.cid}`)
    await shot(page, 'piece-too-large')
  }
)

scenario('a link can name the provider of a piece', async (page) => {
  await page.goto(piece('unknown'))
  expect(await errorTitle(page)).toBe('No provider has this piece')
  await page.goto(
    piece('unknown', `/?provider=${encodeURIComponent(content.provider)}`)
  )
  await showsCode(page, 'not on chain yet')
})

scenario('the apex and the address box open pieces', async (page) => {
  const { cid } = content.pieces.file
  await page.goto(`${apex}/piece/${cid}`)
  await showsCode(page, 'A raw piece')
  expect(page.url()).toBe(piece('file'))
  // The file is saved under the whole PieceCID, not under the shortened name on screen.
  expect(
    await page
      .locator('a[href*="download=true"]')
      .evaluateAll((links) =>
        links.map((link) =>
          new URL((link as HTMLAnchorElement).href).searchParams.get('filename')
        )
      )
  ).toContain(cid.toString())
  // A legacy PieceCID v1 is refused with the reason: as text for a client that is no tab,
  // as the app's error screen in a tab, and in the address box.
  const v1 = 'baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq'
  const refused = await page.request.get(`${apex}/piece/${v1}`, {
    headers: { accept: '*/*' },
  })
  expect(refused.status()).toBe(400)
  expect(await refused.text()).toContain('legacy PieceCID v1')
  const shown = await page.goto(`${apex}/piece/${v1}`)
  expect(shown?.status()).toBe(400)
  await page.getByText('PieceCID v1 not supported').waitFor()
  await page.getByText('Use the PieceCID v2').waitFor()
  // So is an address under `/piece/` that names no PieceCID.
  await page.goto(`${apex}/piece/bafkzcibca`)
  await page.getByText('Not a PieceCID v2').waitFor()
  // A retry cannot fix an address, so the error leads back to the address box.
  await page.getByRole('button', { name: 'Open another address' }).click()
  await page.waitForSelector('input[name="address"]')
  // An address under `/ipfs/` that names no CID gets the error screen too, and text for other clients.
  const noCid = await page.request.get(`${apex}/ipfs/notacid`, {
    headers: { accept: '*/*' },
  })
  expect(noCid.status()).toBe(400)
  expect(await noCid.text()).toContain('names no CID')
  // So does a client that lists HTML only to refuse it.
  const refusesHtml = await page.request.get(`${apex}/ipfs/notacid`, {
    headers: { accept: 'text/html;q=0, text/plain' },
  })
  expect(refusesHtml.headers()['content-type']).toContain('text/plain')
  const noCidShown = await page.goto(`${apex}/ipfs/notacid`)
  expect(noCidShown?.status()).toBe(400)
  await page.getByText('Not a CID').waitFor()
  await page.getByRole('button', { name: 'Open another address' }).waitFor()
  await page.goto(`${apex}/`)
  await page.fill('input[name="address"]', v1)
  await page.click('button[type="submit"]')
  await page.waitForFunction(() =>
    (document.querySelector('form')?.textContent ?? '').includes(
      'legacy PieceCID v1'
    )
  )
  // A provider's own URL of a piece opens the piece and asks that provider.
  await page.fill(
    'input[name="address"]',
    `${content.provider}/piece/${content.pieces.unknown.cid}`
  )
  await page.click('button[type="submit"]')
  await showsCode(page, 'not on chain yet')
  expect(new URL(page.url()).host.split('.')[0]).toBe(
    pieceLabel(CID.parse(content.pieces.unknown.cid))
  )
})
