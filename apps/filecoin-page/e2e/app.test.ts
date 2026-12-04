/**
 * End-to-end tests. `global-setup.ts` builds the app against fake services
 * and serves it. Each test opens a fresh Chromium profile on the served app
 * and goes through one kind of content: a stored website, a file tree and
 * its viewers, DNSLink names, and share links.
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

import { type Browser, chromium, type Page } from 'playwright'
import { afterAll, beforeAll, expect, inject, test } from 'vitest'
import { dnslinkLabel } from '../src/shared/address.ts'
import { pattern } from '../test/helpers/fixture.ts'

const content = inject('e2e')
const apex = `http://localhost:${content.port}`
const here = new URL('..', import.meta.url).pathname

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
 * screenshot in `e2e/`.
 */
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
          path: `${here}e2e/fail-${name.replace(/\W+/g, '-')}.png`,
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
    await page.goto(url(content.folder, '/clip.mp4'))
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
    expect(range).toStrictEqual({
      status: 206,
      length: 1000,
      first: pattern(300_000, 7)[1000],
      header: 'bytes 1000-1999/300000',
    })
    // A file no viewer opens.
    await page.goto(url(content.folder, '/data.bin'))
    await page.waitForSelector('.view-binary a[download]')
    await shot(page, 'binary')
    // A path that does not exist.
    await page.goto(url(content.folder, '/missing.txt'))
    await page.waitForSelector('[role="alert"] h1')
    expect(await page.textContent('[role="alert"] h1')).toBe(
      'Nothing at this path'
    )
    await shot(page, 'error')
  }
)

scenario(
  'the file browser can show a web page folder under /_fp/browse',
  async (page) => {
    await page.goto(url(content.site, '/_fp/browse/'))
    await page.waitForSelector('.view-html iframe')
    const frame = page.frameLocator('.view-html iframe')
    await frame.locator('#hello').waitFor()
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

scenario('an open share link decrypts in the browser', async (page) => {
  await page.goto(content.shareLink)
  await page.waitForSelector('[data-trust="encrypted"]')
  // The key left the address bar before any request.
  expect(!page.url().includes('&k=')).toBeTruthy()
  expect(page.url().startsWith(url(content.envelope))).toBeTruthy()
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
      '5 items'
  )
  await shot(page, 'share')
  // No file name reaches the address bar.
  expect(!page.url().includes('secret')).toBeTruthy()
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

scenario('the file browser fits a phone', async (page) => {
  await page.setViewportSize({ width: 375, height: 812 })
  for (const path of ['/', '/src/main.ts', '/img/pic.svg', '/clip.mp4']) {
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
