import { base36 } from 'multiformats/bases/base36'
import { CID } from 'multiformats/cid'
import { describe, expect, it } from 'vitest'
import {
  cidLabel,
  contentUrl,
  dnslinkDomain,
  dnslinkLabel,
  dnslinkUrl,
  encodePath,
  parseAddressInput,
  parseContentHost,
  parseSiteHost,
  pathSegments,
} from '../src/shared/address.ts'

const V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
const V0 = 'QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR'

describe('content hosts', () => {
  it('reads the root CID from the first label', () => {
    const host = parseContentHost(`${V1}.filecoin.page`)
    expect(host?.cid.toString()).toBe(V1)
    expect(host?.base).toBe('filecoin.page')
    expect(parseContentHost(`${V1}.localhost:5173`)?.base).toBe(
      'localhost:5173'
    )
  })

  it('reads a short CID and a base36 label, as cidLabel writes them', () => {
    // The identity CID of `hello` has a 16-character label.
    const short = CID.parse('bafkqablimvwgy3y')
    expect(cidLabel(short)).toBe('bafkqablimvwgy3y')
    expect(
      parseContentHost(`${cidLabel(short)}.filecoin.page`)?.cid.toString()
    ).toBe(short.toString())
    const b36 = CID.parse(V1).toString(base36)
    expect(parseContentHost(`${b36}.filecoin.page`)?.cid.toString()).toBe(V1)
  })

  it('reads nothing from the apex or a plain label', () => {
    for (const host of ['filecoin.page', 'localhost:5173', 'www.filecoin.page'])
      expect(parseSiteHost(host), host).toBe(undefined)
  })

  it('writes a CIDv0 as a CIDv1 label, and refuses a label over 63 characters', () => {
    expect(contentUrl(CID.parse(V0), 'filecoin.page', 'https:', '/a?b#c')).toBe(
      `https://${CID.parse(V0).toV1()}.filecoin.page/a?b#c`
    )
    const long = CID.parse(
      'bafkrgqhhyivzstcz3hhswshfjgy6ertgmnqeleynhwt4dlfsthi4hn7zgh4uvlsb5xncykzapi3ocd4lzogukir6ksdy6wzrnz6ohnv4aglcs'
    )
    expect(cidLabel(long)).toBe(undefined)
    expect(() => contentUrl(long, 'filecoin.page', 'https:')).toThrow(
      RangeError
    )
  })
})

describe('DNSLink hosts', () => {
  it('inlines a name into one label and back', () => {
    for (const [domain, label] of [
      ['docs.ipfs.tech', 'docs-ipfs-tech'],
      ['en.wikipedia-on-ipfs.org', 'en-wikipedia--on--ipfs-org'],
    ] as const) {
      expect(dnslinkLabel(domain)).toBe(label)
      expect(dnslinkDomain(label)).toBe(domain)
      expect(parseSiteHost(`${label}.filecoin.page`)).toStrictEqual({
        kind: 'dnslink',
        domain,
        base: 'filecoin.page',
      })
    }
    expect(dnslinkUrl('docs.ipfs.tech', 'filecoin.page', 'https:', '/x')).toBe(
      'https://docs-ipfs-tech.filecoin.page/x'
    )
  })

  it('prefers a CID, and refuses a label that holds no name', () => {
    expect(parseSiteHost(`${V1}.filecoin.page`)?.kind).toBe('cid')
    for (const label of ['www', 'a--b', '-a-b', 'a-b-', 'a---b'])
      expect(dnslinkDomain(label), label).toBe(undefined)
    expect(dnslinkLabel(`${'a'.repeat(40)}.${'b'.repeat(40)}`)).toBe(undefined)
  })
})

describe('parseAddressInput', () => {
  it('reads a CID in every form people paste', () => {
    for (const [text, rest] of [
      [V1, '/'],
      [V0, '/'],
      [`${V1}/a/b.txt`, '/a/b.txt'],
      [`ipfs://${V1}/a?x=1`, '/a?x=1'],
      [`/ipfs/${V1}`, '/'],
      [`https://dweb.link/ipfs/${V1}/a/`, '/a/'],
      [`https://${V1}.ipfs.dweb.link/a#frag`, '/a#frag'],
      [`  ${V1}\n`, '/'],
    ] as const) {
      const parsed = parseAddressInput(text)
      expect(parsed?.kind, text).toBe('content')
      expect(parsed?.kind === 'content' && parsed.rest, text).toBe(rest)
    }
  })

  it('reads a share link, with its fragment whole', () => {
    const parsed = parseAddressInput(
      `https://viewer.filecoin.cloud/#v1/${V1}&d=AAAA&k=fak1_x`
    )
    expect(parsed?.kind === 'share' && parsed.fragment).toStrictEqual(
      `v1/${V1}&d=AAAA&k=fak1_x`
    )
  })

  it('reads a DNSLink name', () => {
    for (const [text, domain, rest] of [
      ['docs.ipfs.tech', 'docs.ipfs.tech', '/'],
      ['ipns://docs.ipfs.tech/install/', 'docs.ipfs.tech', '/install/'],
      ['/ipns/docs.ipfs.tech', 'docs.ipfs.tech', '/'],
      ['https://dweb.link/ipns/docs.ipfs.tech/a', 'docs.ipfs.tech', '/a'],
      [
        'https://Docs.IPFS.tech/concepts/?q=1',
        'docs.ipfs.tech',
        '/concepts/?q=1',
      ],
    ] as const)
      expect(parseAddressInput(text), text).toStrictEqual({
        kind: 'dnslink',
        domain,
        rest,
      })
  })

  it('reads a short CID, and a host of this gateway by the rule for hosts', () => {
    // An identity CID is 15 characters.
    const short = 'bafkqablimvwgy3y'
    for (const text of [short, `https://${short}.filecoin.page/`])
      expect(parseAddressInput(text), text).toMatchObject({
        kind: 'content',
        rest: '/',
      })
    expect(
      parseAddressInput(
        'https://docs-ipfs-tech.filecoin.page/a',
        'filecoin.page'
      )
    ).toStrictEqual({ kind: 'dnslink', domain: 'docs.ipfs.tech', rest: '/a' })
    expect(parseAddressInput('a.-b.example')).toBe(undefined)
  })

  it('reads nothing from other text', () => {
    for (const text of [
      '',
      'hello',
      'not a cid at all',
      'ipfs://nope',
      '#v1/nope&d=x',
    ])
      expect(parseAddressInput(text), text).toBe(undefined)
  })
})

describe('paths', () => {
  it('reads an encoded slash as a separator', () => {
    expect(pathSegments('/a%2Fb.txt')).toStrictEqual(['a', 'b.txt'])
    expect(pathSegments('/a%20b/%zz/c')).toStrictEqual(['a b', '%zz', 'c'])
    expect(pathSegments('//_fp/x')[0]).toBe('_fp')
    expect(pathSegments('/a%2F..%2Fb/./c')).toStrictEqual(['b', 'c'])
    // A `..` above the root names nothing, so it is an error and not the root.
    expect(() => pathSegments('/a%2F..%2F..%2Fb')).toThrow(/leaves the root/)
    expect(() => pathSegments('../b')).toThrow(/leaves the root/)
  })

  it('decodes and encodes segments', () => {
    expect(pathSegments('/a%20b//c/%E0%A4%A/')).toStrictEqual([
      'a b',
      'c',
      '%E0%A4%A',
    ])
    expect(encodePath(['a b', 'c#d'])).toBe('/a%20b/c%23d')
    expect(encodePath([])).toBe('/')
  })
})
