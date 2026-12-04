import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isDomain, resolveDnsLink, txtValue } from '../src/ipfs/dnslink.ts'

const CID_TEXT = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

/** A resolver over a table of name to TXT values. `null` fails the request. */
function resolver(
  table: Record<string, string[] | null>,
  asked: string[] = []
) {
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const name = (url.searchParams.get('name') ?? '').replace(/^_dnslink\./, '')
    asked.push(`${url.origin} ${name}`)
    const values = table[name]
    if (values === null) return new Response('down', { status: 502 })
    if (values === undefined) return Response.json({ Status: 3 })
    return Response.json({
      Status: 0,
      Answer: [
        { type: 5, TTL: 30, data: 'alias.example.' },
        ...values.map((value) => ({ type: 16, TTL: 120, data: `"${value}"` })),
      ],
    })
  }) as typeof globalThis.fetch
  return { fetch, resolvers: ['https://dns.test/query'], asked }
}

describe('resolveDnsLink', () => {
  it('resolves a name to a CID, a path, and a clamped TTL', async () => {
    const link = await resolveDnsLink(
      'Site.Example',
      resolver({
        'site.example': [
          'v=spf1 -all',
          `dnslink=/ipfs/${CID_TEXT}/docs/v1%20x/`,
        ],
      })
    )
    assert.equal(link.cid.toString(), CID_TEXT)
    assert.deepEqual(link.path, ['docs', 'v1 x'])
    assert.equal(link.ttl, 120)
  })

  it('follows a name that points at another name', async () => {
    const link = await resolveDnsLink(
      'a.example',
      resolver({
        'a.example': ['dnslink=/ipns/b.example'],
        'b.example': [`dnslink=/ipfs/${CID_TEXT}`],
      })
    )
    assert.equal(link.cid.toString(), CID_TEXT)
  })

  it('stops at a loop', async () => {
    await assert.rejects(
      resolveDnsLink(
        'a.example',
        resolver({ 'a.example': ['dnslink=/ipns/a.example'] })
      ),
      { code: 'unsupported' }
    )
  })

  it('refuses an IPNS key, and reports a name without a record', async () => {
    await assert.rejects(
      resolveDnsLink(
        'key.example',
        resolver({
          'key.example': [
            'dnslink=/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
          ],
        })
      ),
      { code: 'unsupported' }
    )
    await assert.rejects(resolveDnsLink('none.example', resolver({})), {
      code: 'no-dnslink',
    })
    await assert.rejects(
      resolveDnsLink(
        'bad.example',
        resolver({ 'bad.example': ['dnslink=/ipfs/nope'] })
      ),
      { code: 'no-dnslink' }
    )
  })

  it('uses the first resolver that answers, and fails when none does', async () => {
    const good = resolver({ 'site.example': [`dnslink=/ipfs/${CID_TEXT}`] })
    const fetch = (async (input: RequestInfo | URL) =>
      String(input).startsWith('https://down.test')
        ? new Response('down', { status: 500 })
        : good.fetch(input)) as typeof globalThis.fetch
    const link = await resolveDnsLink('site.example', {
      fetch,
      resolvers: ['https://down.test/query', 'https://dns.test/query'],
    })
    assert.equal(link.cid.toString(), CID_TEXT)
    await assert.rejects(
      resolveDnsLink('site.example', resolver({ 'site.example': null })),
      {
        code: 'unavailable',
      }
    )
  })
})

describe('TXT values', () => {
  it('joins quoted strings and removes escapes', () => {
    assert.equal(txtValue('"dnslink=/ipfs/" "bafy"'), 'dnslink=/ipfs/bafy')
    assert.equal(txtValue('"a\\"b"'), 'a"b')
    assert.equal(txtValue('plain'), 'plain')
  })

  it('knows a DNS name from other text', () => {
    assert.equal(isDomain('docs.ipfs.tech'), true)
    assert.equal(isDomain('_dnslink.docs.ipfs.tech'), true)
    for (const text of [
      'localhost',
      'a..b',
      '-a.b',
      'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
    ])
      assert.equal(isDomain(text), false, text)
  })
})
