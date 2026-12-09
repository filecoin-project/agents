/**
 * Load-time benchmark. It opens the same content on the deployed
 * filecoin.page, on inbrowser.link, and on viewer.filecoin.cloud in Chromium,
 * and prints the median of each measurement. Each run starts a new browser,
 * so the first visit has an empty profile, and the second visit in the same
 * profile is the warm one.
 *
 * A second Chrome DevTools Protocol connection counts the bytes and the
 * requests of every page and every service worker, because the gateways
 * fetch content from their service workers.
 *
 * Run with `node scripts/bench.ts [runs] [scenario,scenario]`. Behind a proxy,
 * set `HTTPS_PROXY`.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/tot/Network/
 * @module
 */

import { type BrowserContext, chromium, type Page } from 'playwright'

const SHOWCASE = 'bafybeie4wfbrdssutjdqosorlg362wmfihb7hc6eyhnvzovl4ixtay72ne'
const SITE = 'bafybeibngramftgpl42dnssisoed2hom3olqvfidwtatawcxgrcmqtyali'
const IMAGE = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
const VIDEO = 'bafybeigagd5nmnn2iys2f3doro7ydrevyr2mzarwidgadawmamiteydbzi'
/** The demo share's root: a folder that holds `encrypted.fee`. */
const SHARE = 'bafybeia6kofuwyv3w6r3cwhylni3kvrlqgqdcfifgt26w2lr53ifapypb4'
/** `encrypted.fee` itself. viewer.filecoin.cloud opens only this CID. */
const SHARE_FILE = 'bafkreigufhun6omvdxo2kkwhi46kvnmpdecwffkbfm5oj7g4yx46z5ybfq'
/** The grant and the key of the demo share, which holds only sample files. */
const GRANT =
  '&d=pwACAXgocGllY2U6MHg2MDNiNzUxOTM2ODY0YTFiNmY0YzRjZWEzZGZjNmQ5ZgJUK3FzOSH8gE-wLD_2sox-BU5ngOoDUM3BeAxqJPLn2BVJYiJD7gEEWEEE8jKlGIzY_b5Z7xd7IF5Jod0AdWYfCucoQa1pDyLqCRcI2dp0HZLG2Pm6WkdujGQdKHOGFN3VyvBeuNHN1DJyHwVMJ2GDiRpdYQAfno0WBlgwH4W56V-KxFHOGB7W70EKtgwO_u3YLecdBLxrhAgF0psZR3ql2UdDaELUCCxQpjvF&k=fak1_vTqSUTXnWzYtLH_c3gskTCA23o8RfdmfPfAqkpTZ6pg'

const WAIT_MS = 90_000
/** The video position, in seconds, that the seek measurement jumps to. */
const SEEK_TO = 300

/** Resolves when the content of a scenario is on the screen. */
type Ready = (page: Page) => Promise<void>

/** One kind of content, and its address on each site. */
interface Scenario {
  ready: Ready
  /** Resolves when the stored website's own `load` event has fired. */
  loaded?: Ready
  video?: boolean
  urls: Record<string, string>
}

/** The bytes and the requests that reached the network. */
interface Traffic {
  bytes: number
  requests: number
}

/** What one visit measured. Times are milliseconds after the navigation. */
interface Visit extends Partial<Traffic> {
  ttfb?: number | null
  firstPaint?: number | null
  ready?: number
  load?: number
  seek?: number
  atStart?: Traffic
  error?: string
}

/** Wait for text to be visible. Playwright looks inside shadow roots too. */
function text(value: string): Ready {
  return async (page) => {
    await page
      .getByText(value)
      .first()
      .waitFor({ state: 'visible', timeout: WAIT_MS })
  }
}

/** Wait for a condition in the page, across the reloads a first visit makes. */
function condition(test: () => boolean): Ready {
  return async (page) => {
    const end = Date.now() + WAIT_MS
    for (;;) {
      try {
        await page.waitForFunction(test, undefined, {
          timeout: Math.max(1, end - Date.now()),
          polling: 'raf',
        })
        return
      } catch (error) {
        const reloaded = /context|navigat/i.test((error as Error).message)
        if (!reloaded || Date.now() > end) throw error
      }
    }
  }
}

const scenarios: Record<string, Scenario> = {
  folder: {
    ready: text('README.md'),
    urls: {
      'filecoin.page': `https://${SHOWCASE}.filecoin.page/`,
      'inbrowser.link': `https://${SHOWCASE}.ipfs.inbrowser.link/`,
    },
  },
  site: {
    ready: text('Who watches the wallets?'),
    loaded: condition(
      () =>
        document.title.startsWith('Walletbeat') &&
        document.readyState === 'complete'
    ),
    urls: {
      'filecoin.page': `https://${SITE}.filecoin.page/`,
      'inbrowser.link': `https://${SITE}.ipfs.inbrowser.link/`,
    },
  },
  image: {
    ready: condition(() =>
      [...document.images].some(
        (img) => img.complete && img.naturalWidth === 900
      )
    ),
    urls: {
      'filecoin.page': `https://${IMAGE}.filecoin.page/`,
      'inbrowser.link': `https://${IMAGE}.ipfs.inbrowser.link/`,
    },
  },
  video: {
    ready: condition(
      () => (document.querySelector('video')?.readyState ?? 0) >= 3
    ),
    video: true,
    urls: {
      'filecoin.page': `https://${VIDEO}.filecoin.page/`,
      'inbrowser.link': `https://${VIDEO}.ipfs.inbrowser.link/`,
    },
  },
  share: {
    ready: text('hello.ts'),
    urls: {
      'filecoin.page': `https://filecoin.page/#v1/${SHARE}${GRANT}`,
      'viewer.filecoin.cloud': `https://viewer.filecoin.cloud/#v1/${SHARE_FILE}${GRANT}`,
    },
  },
}

/** A request as the meter tracks it. `network` is false for a cached answer. */
interface Tracked {
  bytes: number
  network: boolean | null
}

/**
 * Count the traffic of a browser over its DevTools port. The meter attaches
 * to every page and service worker before the target runs, so it sees the
 * first request of each.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/tot/Target/#method-setAutoAttach
 */
async function meter(port: number) {
  const version = (await (
    await fetch(`http://127.0.0.1:${port}/json/version`)
  ).json()) as { webSocketDebuggerUrl: string }
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  let id = 0
  const send = (method: string, params: object = {}, sessionId?: string) =>
    socket.send(JSON.stringify({ id: ++id, method, params, sessionId }))
  const attach = {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  }
  const requests = new Map<string, Tracked>()
  let started = 0
  let ttfb: number | null = null
  let last = 0

  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    const params = message.params
    const now = Date.now()
    const key = `${message.sessionId}:${params?.requestId}`
    const request = requests.get(key)
    switch (message.method) {
      case 'Target.attachedToTarget':
        send('Network.enable', {}, params.sessionId)
        send('Target.setAutoAttach', attach, params.sessionId)
        send('Runtime.runIfWaitingForDebugger', {}, params.sessionId)
        return
      case 'Network.requestWillBeSent':
        if (!/^https?:/.test(params.request.url)) return
        requests.set(key, { bytes: 0, network: null })
        break
      case 'Network.responseReceived': {
        if (request == null) return
        const { response } = params
        request.network = !(
          response.fromServiceWorker ||
          response.fromDiskCache ||
          response.fromPrefetchCache
        )
        if (
          ttfb == null &&
          params.type === 'Document' &&
          response.status === 200
        )
          ttfb = now - started
        break
      }
      case 'Network.dataReceived':
        if (request == null) return
        request.bytes += params.encodedDataLength
        break
      case 'Network.loadingFinished':
        if (request == null) return
        request.bytes = Math.max(request.bytes, params.encodedDataLength)
        break
      case 'Network.loadingFailed':
        break
      default:
        return
    }
    last = now
  }
  send('Target.setAutoAttach', attach)

  return {
    /** Forget every request and start the clock of a visit. */
    start(): number {
      requests.clear()
      ttfb = null
      started = Date.now()
      last = started
      return started
    },
    /** The time of the first 200 response to a navigation. */
    ttfb: () => ttfb,
    /** The traffic so far. A response a service worker or a cache answered doesn't count. */
    traffic(): Traffic {
      let bytes = 0
      let count = 0
      for (const request of requests.values()) {
        if (request.network === false) continue
        if (request.network == null && request.bytes === 0) continue
        count += 1
        bytes += request.bytes
      }
      return { bytes, requests: count }
    },
    /** Wait until no request has moved for `ms`, for at most 20 seconds. */
    async quiet(ms = 1500): Promise<void> {
      const end = Date.now() + 20_000
      while (Date.now() - last < ms && Date.now() < end)
        await new Promise((resolve) => setTimeout(resolve, 100))
    },
    close: () => socket.close(),
  }
}

/** Open one address in a new tab of the context and measure it. */
async function visit(
  context: BrowserContext,
  counter: Awaited<ReturnType<typeof meter>>,
  scenario: Scenario,
  url: string
): Promise<Visit> {
  const page = await context.newPage()
  let painted: number | null = null
  await page.exposeBinding('__painted', (_, at: number) => {
    if (painted == null || at < painted) painted = at
  })
  await page.waitForTimeout(300)
  const result: Visit = {}
  const started = counter.start()
  try {
    page
      .goto(url, { waitUntil: 'commit', timeout: WAIT_MS })
      .catch(() => undefined)
    await scenario.ready(page)
    result.ready = Date.now() - started
    if (scenario.loaded != null) {
      await scenario.loaded(page)
      result.load = Date.now() - started
    }
    if (scenario.video) {
      result.atStart = counter.traffic()
      const seek = await page.evaluate(
        (to) =>
          new Promise<number>((resolve, reject) => {
            const video = document.querySelector('video') as HTMLVideoElement
            const from = performance.now()
            const done = () => {
              if (!video.seeking && video.readyState >= 3)
                resolve(performance.now() - from)
            }
            video.addEventListener('seeked', done)
            video.addEventListener('canplay', done)
            video.currentTime = to
            setTimeout(() => reject(new Error('The seek timed out')), 60_000)
          }),
        SEEK_TO
      )
      result.seek = Math.round(seek)
    } else {
      await counter.quiet()
    }
  } catch (error) {
    result.error = (error as Error).message.split('\n')[0]
  }
  result.ttfb = counter.ttfb()
  result.firstPaint = painted == null ? null : Math.round(painted - started)
  Object.assign(result, counter.traffic())
  await page.close()
  return result
}

let nextPort = 9400 + Math.floor(Math.random() * 400)

/** Start a browser with an empty profile and visit one address twice. */
async function run(scenario: Scenario, url: string) {
  const port = nextPort++
  const proxy = process.env.HTTPS_PROXY
  const browser = await chromium.launch({
    proxy: proxy == null ? undefined : { server: proxy },
    args: [`--remote-debugging-port=${port}`],
  })
  try {
    const counter = await meter(port)
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    })
    await context.addInitScript(() => {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name !== 'first-contentful-paint') continue
          const report = (window as { __painted?: (at: number) => void })
            .__painted
          report?.(performance.timeOrigin + entry.startTime)
        }
      }).observe({ type: 'paint', buffered: true })
    })
    const cold = await visit(context, counter, scenario, url)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const warm = await visit(context, counter, scenario, url)
    counter.close()
    return { cold, warm }
  } finally {
    await browser.close()
  }
}

/** The median of the numbers that were measured. */
function median(values: (number | null | undefined)[]): string {
  const sorted = values
    .filter((value): value is number => value != null)
    .sort((a, b) => a - b)
  if (sorted.length === 0) return '-'
  const middle = sorted.length >> 1
  const value =
    sorted.length % 2 === 1
      ? (sorted[middle] as number)
      : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
  return String(Math.round(value))
}

/** Print one line. */
function print(line: string): void {
  process.stdout.write(`${line}\n`)
}

const runs = Number(process.argv[2] ?? 5)
const only = process.argv[3]?.split(',')
const results = new Map<string, { cold: Visit; warm: Visit }[]>()

for (let index = 0; index < runs; index++) {
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (only != null && !only.includes(name)) continue
    const sites = Object.entries(scenario.urls)
    // Alternate which site goes first, so neither always meets a warmed provider.
    if (index % 2 === 1) sites.reverse()
    for (const [site, url] of sites) {
      const key = `${name} on ${site}`
      const result = await run(scenario, url)
      results.set(key, [...(results.get(key) ?? []), result])
      print(`${key} #${index + 1}: ${JSON.stringify(result)}`)
    }
  }
}

print('\nMedians. Times are in ms, and bytes are in kB.')
for (const [key, list] of results) {
  for (const temperature of ['cold', 'warm'] as const) {
    const visits = list.map((result) => result[temperature])
    const pick = (read: (visit: Visit) => number | null | undefined) =>
      median(visits.map(read))
    print(
      [
        `${key}, ${temperature}:`,
        `first byte ${pick((v) => v.ttfb)}`,
        `first paint ${pick((v) => v.firstPaint)}`,
        `content ${pick((v) => v.ready)}`,
        `load event ${pick((v) => v.load)}`,
        `seek ${pick((v) => v.seek)}`,
        `requests ${pick((v) => v.requests)}`,
        `kB ${pick((v) => (v.bytes == null ? null : v.bytes / 1000))}`,
        `kB before the seek ${pick((v) => (v.atStart == null ? null : v.atStart.bytes / 1000))}`,
        `failed ${visits.filter((v) => v.error != null).length} of ${visits.length}`,
      ].join(' | ')
    )
  }
}
