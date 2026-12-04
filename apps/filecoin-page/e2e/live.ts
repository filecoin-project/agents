/**
 * Live checks. They run the gateway's own code in Node.js against the real
 * routers, the real DNS resolvers, and real storage providers, and print
 * what each request cost. The unit and browser tests use fakes, so this is
 * the one place that notices a provider or a router changing its answers.
 *
 * The CIDs are public content that was on HTTP providers on 2026-12-04. A
 * check that fails may mean the content moved, not that the gateway broke.
 *
 * Run with `pnpm test:live`. Behind a proxy, set `NODE_USE_ENV_PROXY=1`.
 *
 * @see https://nodejs.org/api/cli.html#node_use_env_proxy1
 * @module
 */

import assert from 'node:assert/strict'
import { CID } from 'multiformats/cid'
import { resolveDnsLink } from '../src/ipfs/dnslink.ts'
import { Gateway } from '../src/ipfs/gateway.ts'
import { Network } from '../src/ipfs/network.ts'
import { findProviders } from '../src/ipfs/routing.ts'

const ROUTERS = ['https://cid.contact', 'https://delegated-ipfs.dev']
const RESOLVERS = [
  'https://cloudflare-dns.com/dns-query',
  'https://dns.google/resolve',
]

/** A website on a Filecoin storage provider: walletbeat.eth, on a Curio PDP node. */
const SITE = 'bafybeibngramftgpl42dnssisoed2hom3olqvfidwtatawcxgrcmqtyali'
/** A folder of six files without an `index.html`, on Filecoin storage providers. */
const FOLDER = 'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34'
/** One 120 kB JPEG as a raw block. */
const IMAGE = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
/** A 167 MB WebM video, for byte ranges. */
const VIDEO = 'bafybeigagd5nmnn2iys2f3doro7ydrevyr2mzarwidgadawmamiteydbzi'
/** A DNSLink name whose content is on an HTTP gateway. */
const NAME = 'peerpad.net'

let requests: string[] = []
const traced: typeof fetch = async (input, init) => {
  const started = performance.now()
  const url = String(input instanceof Request ? input.url : input)
  try {
    const response = await fetch(input, init)
    requests.push(
      `      ${response.status} ${Math.round(performance.now() - started)} ms ${url}`
    )
    return response
  } catch (error) {
    requests.push(`      failed ${url}: ${(error as Error).message}`)
    throw error
  }
}

let failed = 0

/** Run one check with a gateway that has empty caches, and print its requests. */
async function check(
  name: string,
  run: (gateway: Gateway) => Promise<string>
): Promise<void> {
  requests = []
  const started = performance.now()
  try {
    const result = await run(
      new Gateway(new Network({ routers: ROUTERS, fetch: traced }))
    )
    process.stdout.write(
      `ok    ${name}: ${result} (${Math.round(performance.now() - started)} ms)\n`
    )
  } catch (error) {
    failed++
    process.stdout.write(
      `FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}\n`
    )
  }
  if (process.env.LIVE_VERBOSE != null || requests.length <= 12)
    process.stdout.write(`${requests.join('\n')}\n`)
  else process.stdout.write(`      ${requests.length} requests\n`)
}

/** Read a whole body and return its length. */
async function drain(body: ReadableStream<Uint8Array>): Promise<number> {
  let length = 0
  for await (const chunk of body) length += chunk.length
  return length
}

await check('both routers list HTTPS providers', async () => {
  const origins: string[] = []
  await findProviders(CID.parse(SITE), {
    routers: ROUTERS,
    fetch: traced,
    onProvider: (origin) => origins.push(origin),
  })
  assert.ok(origins.length > 0, 'no provider')
  assert.equal(
    requests.filter((line) => line.trim().startsWith('200')).length,
    ROUTERS.length,
    'a router did not answer'
  )
  return origins.join(', ')
})

await check('a website folder opens its index.html', async (gateway) => {
  const file = await gateway.open(CID.parse(SITE), [], { index: true })
  assert.ok('body' in file, 'the root has no index.html')
  assert.equal(file.stat.type, 'text/html')
  assert.equal(await drain(file.body), file.stat.size)
  return `${file.stat.size} bytes of HTML`
})

await check('a folder without index.html lists its files', async (gateway) => {
  const root = CID.parse(FOLDER)
  const stat = await gateway.stat(root, [])
  assert.equal(stat.kind, 'directory')
  assert.equal(stat.index, false)
  const paths: string[] = []
  for await (const batch of gateway.tree(root, []))
    paths.push(...batch.map((entry) => entry.path))
  assert.ok(paths.includes('readme'))
  return paths.join(', ')
})

await check('a single file opens and gets its type', async (gateway) => {
  const file = await gateway.open(CID.parse(IMAGE), [])
  assert.ok('body' in file)
  assert.equal(file.stat.type, 'image/jpeg')
  assert.equal(await drain(file.body), file.stat.size)
  return `${file.stat.size} bytes of ${file.stat.type}`
})

await check(
  'a byte range of a large file costs only that range',
  async (gateway) => {
    const first = 100_000_000
    const file = await gateway.open(CID.parse(VIDEO), [], {
      range: { first, last: first + 999_999 },
    })
    assert.ok('body' in file)
    assert.equal(file.start, first)
    assert.equal(await drain(file.body), 1_000_000)
    return `1 MB from byte ${first} of ${file.stat.size}`
  }
)

await check('a DNSLink name resolves and its site opens', async (gateway) => {
  const link = await resolveDnsLink(NAME, {
    resolvers: RESOLVERS,
    fetch: traced,
  })
  const file = await gateway.open(link.cid, link.path, { index: true })
  assert.ok('body' in file, 'the name points at a folder without index.html')
  assert.equal(await drain(file.body), file.stat.size)
  return `${NAME} is ${link.cid}`
})

process.stdout.write(
  failed === 0
    ? '\nAll live checks passed\n'
    : `\n${failed} live checks failed\n`
)
process.exit(failed === 0 ? 0 : 1)
