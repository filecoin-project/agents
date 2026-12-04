import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CID } from 'multiformats/cid'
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
    assert.equal(host?.cid.toString(), V1)
    assert.equal(host?.base, 'filecoin.page')
    assert.equal(
      parseContentHost(`${V1}.localhost:5173`)?.base,
      'localhost:5173'
    )
  })

  it('reads nothing from the apex or a plain label', () => {
    for (const host of ['filecoin.page', 'localhost:5173', 'www.filecoin.page'])
      assert.equal(parseSiteHost(host), undefined, host)
  })

  it('writes a CIDv0 as a CIDv1 label, and refuses a label over 63 characters', () => {
    assert.equal(
      contentUrl(CID.parse(V0), 'filecoin.page', 'https:', '/a?b#c'),
      `https://${CID.parse(V0).toV1()}.filecoin.page/a?b#c`
    )
    const long = CID.parse(
      'bafkrgqhhyivzstcz3hhswshfjgy6ertgmnqeleynhwt4dlfsthi4hn7zgh4uvlsb5xncykzapi3ocd4lzogukir6ksdy6wzrnz6ohnv4aglcs'
    )
    assert.equal(cidLabel(long), undefined)
    assert.throws(() => contentUrl(long, 'filecoin.page', 'https:'), RangeError)
  })
})

describe('DNSLink hosts', () => {
  it('inlines a name into one label and back', () => {
    for (const [domain, label] of [
      ['docs.ipfs.tech', 'docs-ipfs-tech'],
      ['en.wikipedia-on-ipfs.org', 'en-wikipedia--on--ipfs-org'],
    ] as const) {
      assert.equal(dnslinkLabel(domain), label)
      assert.equal(dnslinkDomain(label), domain)
      assert.deepEqual(parseSiteHost(`${label}.filecoin.page`), {
        kind: 'dnslink',
        domain,
        base: 'filecoin.page',
      })
    }
    assert.equal(
      dnslinkUrl('docs.ipfs.tech', 'filecoin.page', 'https:', '/x'),
      'https://docs-ipfs-tech.filecoin.page/x'
    )
  })

  it('prefers a CID, and refuses a label that holds no name', () => {
    assert.equal(parseSiteHost(`${V1}.filecoin.page`)?.kind, 'cid')
    for (const label of ['www', 'a--b', '-a-b', 'a-b-'])
      assert.equal(dnslinkDomain(label), undefined, label)
    assert.equal(dnslinkLabel(`${'a'.repeat(40)}.${'b'.repeat(40)}`), undefined)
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
      assert.equal(parsed?.kind, 'content', text)
      assert.equal(parsed?.kind === 'content' && parsed.rest, rest, text)
    }
  })

  it('reads a share link, with its fragment whole', () => {
    const parsed = parseAddressInput(
      `https://viewer.filecoin.cloud/#v1/${V1}&d=AAAA&k=fak1_x`
    )
    assert.deepEqual(
      parsed?.kind === 'share' && parsed.fragment,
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
      assert.deepEqual(
        parseAddressInput(text),
        { kind: 'dnslink', domain, rest },
        text
      )
  })

  it('reads nothing from other text', () => {
    for (const text of [
      '',
      'hello',
      'not a cid at all',
      'ipfs://nope',
      '#v1/nope&d=x',
    ])
      assert.equal(parseAddressInput(text), undefined, text)
  })
})

describe('paths', () => {
  it('decodes and encodes segments', () => {
    assert.deepEqual(pathSegments('/a%20b//c/%E0%A4%A/'), [
      'a b',
      'c',
      '%E0%A4%A',
    ])
    assert.equal(encodePath(['a b', 'c#d']), '/a%20b/c%23d')
    assert.equal(encodePath([]), '/')
  })
})
