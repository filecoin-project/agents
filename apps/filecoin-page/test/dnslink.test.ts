import { describe, expect, it } from 'vitest'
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
    expect(link.cid.toString()).toBe(CID_TEXT)
    expect(link.path).toStrictEqual(['docs', 'v1 x'])
    expect(link.ttl).toBe(120)
  })

  it('follows a name that points at another name', async () => {
    const link = await resolveDnsLink(
      'a.example',
      resolver({
        'a.example': ['dnslink=/ipns/b.example'],
        'b.example': [`dnslink=/ipfs/${CID_TEXT}`],
      })
    )
    expect(link.cid.toString()).toBe(CID_TEXT)
  })

  it('stops at a loop', async () => {
    await expect(
      resolveDnsLink(
        'a.example',
        resolver({ 'a.example': ['dnslink=/ipns/a.example'] })
      )
    ).rejects.toMatchObject({ code: 'unsupported' })
  })

  it('refuses an IPNS key, and reports a name without a record', async () => {
    await expect(
      resolveDnsLink(
        'key.example',
        resolver({
          'key.example': [
            'dnslink=/ipns/k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
          ],
        })
      )
    ).rejects.toMatchObject({ code: 'unsupported' })
    await expect(
      resolveDnsLink('none.example', resolver({}))
    ).rejects.toMatchObject({
      code: 'no-dnslink',
    })
    await expect(
      resolveDnsLink(
        'bad.example',
        resolver({ 'bad.example': ['dnslink=/ipfs/nope'] })
      )
    ).rejects.toMatchObject({ code: 'no-dnslink' })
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
    expect(link.cid.toString()).toBe(CID_TEXT)
    await expect(
      resolveDnsLink('site.example', resolver({ 'site.example': null }))
    ).rejects.toMatchObject({
      code: 'unavailable',
    })
  })
})

describe('TXT values', () => {
  it('joins quoted strings and removes escapes', () => {
    expect(txtValue('"dnslink=/ipfs/" "bafy"')).toBe('dnslink=/ipfs/bafy')
    expect(txtValue('"a\\"b"')).toBe('a"b')
    expect(txtValue('plain')).toBe('plain')
  })

  it('knows a DNS name from other text', () => {
    expect(isDomain('docs.ipfs.tech')).toBe(true)
    expect(isDomain('_dnslink.docs.ipfs.tech')).toBe(true)
    for (const text of [
      'localhost',
      'a..b',
      '-a.b',
      'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8',
    ])
      expect(isDomain(text), text).toBe(false)
  })
})
