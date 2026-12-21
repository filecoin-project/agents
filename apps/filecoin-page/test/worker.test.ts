import { env } from 'cloudflare:workers'
import { setupNetwork } from '@msw/cloudflare'
import { http } from 'msw'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import worker from '../worker/index.ts'

const V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
const LEGACY_PIECE =
  'baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq'

const SHELL = '<!doctype html><title>filecoin.page</title>'

const network = setupNetwork()
network.configure({
  onUnhandledFrame: 'error',
  handlers: [
    http.get(
      /^https:\/\/(?:[a-z0-9]+\.)?filecoin\.page\/$/,
      () =>
        new Response(SHELL, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
    ),
  ],
})
beforeAll(() => network.enable())
afterEach(() => {
  network.resetHandlers()
  vi.unstubAllEnvs()
})
afterAll(() => network.disable())

/** Route the static assets binding through the fetch intercepted by MSW. */
function request(
  url: string,
  init?: RequestInit<IncomingRequestCfProperties>
): Promise<Response> {
  return worker.fetch(new Request(url, init), {
    ...env,
    ASSETS: { fetch } as Env['ASSETS'],
  })
}

describe('worker', () => {
  it('reports a deployment error when the app shell is missing', async () => {
    network.use(
      http.get(
        'https://filecoin.page/',
        () => new Response(null, { status: 404 })
      )
    )
    const response = await request('https://filecoin.page/_fp/browse/')
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('The app shell is missing')
  })

  it('refuses service worker script registration on any path', async () => {
    const response = await request(`https://${V1}.filecoin.page/sw.js`, {
      headers: { 'service-worker': 'script' },
    })
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('service worker')
  })

  it('blocks reserved /_fp/ spellings while serving /_fp/browse/ and /_fp/share', async () => {
    for (const path of ['/%5Ffp/x', '//_fp/x', '/_fp/missing.js'])
      expect((await request(`https://filecoin.page${path}`)).status, path).toBe(
        404
      )
    for (const path of ['/_fp/browse/', '/_fp/share'])
      expect((await request(`https://filecoin.page${path}`)).status, path).toBe(
        200
      )
  })

  it('rejects path traversal above root and disallowed HTTP methods', async () => {
    for (const path of ['/%2e%2e%2Fx', '/a%2F..%2F..%2Fx'])
      expect((await request(`https://filecoin.page${path}`)).status, path).toBe(
        400
      )
    expect(
      (await request('https://filecoin.page/', { method: 'POST' })).status
    ).toBe(405)
  })

  it('redirects www and /ipfs/ path addresses to their canonical origin', async () => {
    const www = await request('https://www.filecoin.page/docs?x=1')
    expect(www.status).toBe(301)
    expect(www.headers.get('location')).toBe('https://filecoin.page/docs?x=1')

    const ipfs = await request(`https://filecoin.page/ipfs/${V1}/about/`)
    expect(ipfs.status).toBe(301)
    expect(ipfs.headers.get('location')).toBe(
      `https://${V1}.filecoin.page/about/`
    )
  })

  it('sets apex COOP and frame-ancestors CSP, and content-origin Link preloads', async () => {
    vi.stubEnv('DEV', false)
    const apex = await request('https://filecoin.page/')
    expect(apex.status).toBe(200)
    expect(await apex.text()).toBe(SHELL)
    expect(apex.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(apex.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'"
    )

    const content = await request(`https://${V1}.filecoin.page/`, {
      headers: { 'sec-fetch-dest': 'document' },
    })
    expect(content.status).toBe(200)
    expect(content.headers.get('cross-origin-opener-policy')).toBeNull()
    expect(content.headers.get('content-security-policy')).not.toContain(
      'frame-ancestors'
    )
    expect(content.headers.get('link')).toContain(`rel=preload`)
  })

  it('negotiates HTML vs plain text on malformed /piece/ and /ipfs/ addresses', async () => {
    for (const path of [
      `/piece/${LEGACY_PIECE}`,
      '/piece/not-a-cid',
      '/ipfs/notacid',
    ]) {
      for (const accept of ['*/*', 'text/html;q=0, text/plain']) {
        const plain = await request(`https://filecoin.page${path}`, {
          headers: { accept },
        })
        expect(plain.status, `${path} ${accept}`).toBe(400)
        expect(plain.headers.get('content-type')).toContain('text/plain')
      }
      const html = await request(`https://filecoin.page${path}`, {
        headers: { accept: 'text/html,application/xhtml+xml' },
      })
      expect(html.status, `${path} html`).toBe(400)
      expect(html.headers.get('content-type')).toContain('text/html')
    }
  })
})
