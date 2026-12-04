import { describe, expect, it } from 'vitest'
import {
  canonicalLocation,
  MAX_REDIRECTS_BYTES,
  matchRedirects,
  parseRedirects,
  type RedirectRule,
  RedirectsError,
} from '../src/shared/redirects.ts'

const parse = (text: string): RedirectRule[] =>
  parseRedirects(new TextEncoder().encode(text))

/** Match a path written as a URL path, with its query. */
const match = (rules: RedirectRule[], path: string, search = '') =>
  matchRedirects(
    rules,
    path
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => decodeURIComponent(segment)),
    search
  )

describe('parseRedirects', () => {
  it('reads rules, skips comments and blank lines, and defaults to 301', () => {
    const rules = parse(
      '# A comment\n\n  /old  /new  \r\n/spa/*\t/index.html 200\n/gone /gone.html 410\n'
    )
    expect(rules).toStrictEqual([
      { from: ['old'], to: '/new', status: 301, line: 3 },
      { from: ['spa', '*'], to: '/index.html', status: 200, line: 4 },
      { from: ['gone'], to: '/gone.html', status: 410, line: 5 },
    ])
  })

  it('takes URL targets for redirects', () => {
    const rules = parse(
      '/a https://example.net/a 302\n/b ipfs://bafkqaaa/x\n/c ipns://docs.ipfs.tech/ 308'
    )
    expect(rules.map((rule) => rule.to)).toStrictEqual([
      'https://example.net/a',
      'ipfs://bafkqaaa/x',
      'ipns://docs.ipfs.tech/',
    ])
  })

  it('decodes literal segments of the pattern', () => {
    expect(parse('/caf%C3%A9 /coffee')[0]?.from).toStrictEqual(['café'])
  })

  it.each([
    ['/a', 'Line 1: a rule needs a path and a target'],
    ['/a /b 301 extra', 'Line 1: a rule has at most three fields'],
    ['a /b', 'Line 1: the path must start with /'],
    ['/a /b 999', 'Line 1: status 999 is not allowed'],
    ['/a /b abc', 'Line 1: status abc is not allowed'],
    ['/a /b 200!', 'Line 1: forced rules (200!) are not supported'],
    ['/a ftp://example.net', 'Line 1: a URL target must use http'],
    ['/a b', 'Line 1: the target must be a path that starts with /'],
    ['/a https://example.net 200', 'Line 1: a rule with status 200'],
    ['/a https://example.net 404', 'Line 1: a rule with status 404'],
    ['/a/*/b /c', 'Line 1: * may only stand alone at the end'],
    ['/a* /c', 'Line 1: * may only stand alone at the end'],
    ['/:id/:id /c', 'Line 1: the placeholder :id appears twice'],
    ['/:splat /c', 'Line 1: :splat is the name of what * matches'],
    ['# ok\n/fine /x\n/bad', 'Line 3: a rule needs a path and a target'],
  ])('refuses %j', (text, message) => {
    expect(() => parse(text)).toThrow(RedirectsError)
    expect(() => parse(text)).toThrow(message)
  })

  it('refuses a file over 64 KiB and one that is not UTF-8', () => {
    const big = new Uint8Array(MAX_REDIRECTS_BYTES + 1).fill(0x23)
    expect(() => parseRedirects(big)).toThrow('the limit is 65536')
    expect(() => parseRedirects(new Uint8Array([0xff, 0xfe]))).toThrow(
      'not UTF-8'
    )
    // Exactly 64 KiB of comment is fine.
    expect(
      parseRedirects(new Uint8Array(MAX_REDIRECTS_BYTES).fill(0x23))
    ).toStrictEqual([])
  })
})

describe('canonicalLocation', () => {
  it('resolves dot segments and encodes each segment once', () => {
    expect(canonicalLocation('/a/./b/../c/')).toBe('/a/c/')
    expect(canonicalLocation('/a%2F..%2Fb?x=1#top')).toBe('/b?x=1#top')
    expect(canonicalLocation('/caf%C3%A9 x')).toBe('/caf%C3%A9%20x')
    expect(canonicalLocation('/a\\..\\b')).toBe('/a%5C..%5Cb')
    expect(canonicalLocation('/a/..')).toBe('/')
    expect(canonicalLocation('/a/b/..')).toBe('/a/')
    expect(canonicalLocation('/')).toBe('/')
  })

  it('refuses a path that climbs above the root', () => {
    expect(() => canonicalLocation('/../x')).toThrow(
      'This path leaves the root'
    )
    expect(() => canonicalLocation('/a/%2E%2E/%2E%2E/x')).toThrow(
      'This path leaves the root'
    )
  })
})

describe('matchRedirects', () => {
  it('serves a single-page app from one catch-all rule', () => {
    const rules = parse('/* /index.html 200')
    expect(match(rules, '/users/42/')).toStrictEqual({
      kind: 'serve',
      status: 200,
      path: '/index.html',
    })
  })

  it('takes the first rule that matches', () => {
    const rules = parse('/a/* /first 302\n/a/b /second 302')
    expect(match(rules, '/a/b')).toMatchObject({ location: '/first' })
  })

  it('matches a pattern whole, not inside a longer path', () => {
    const rules = parse('/a /b')
    expect(match(rules, '/x/a')).toBeUndefined()
    expect(match(rules, '/a/x')).toBeUndefined()
    expect(match(rules, '/a/')).toMatchObject({ location: '/b' })
  })

  it('fills placeholders and the splat, encoded', () => {
    const rules = parse(
      '/posts/:year/:slug /blog/:year/:slug/ 301\n/docs/* https://example.net/docs/:splat 302'
    )
    expect(match(rules, '/posts/2024/hello%20world')).toStrictEqual({
      kind: 'redirect',
      status: 301,
      location: '/blog/2024/hello%20world/',
    })
    expect(match(rules, '/docs/a/b%2Fc')).toStrictEqual({
      kind: 'redirect',
      status: 302,
      location: 'https://example.net/docs/a/b%2Fc',
    })
  })

  it('lets a splat match nothing', () => {
    const rules = parse('/docs/* /manual/:splat 301')
    expect(match(rules, '/docs')).toMatchObject({ location: '/manual/' })
  })

  it('leaves a placeholder the pattern does not have, such as a port', () => {
    const rules = parse('/a http://example.net:8080/:other 302')
    expect(match(rules, '/a')).toMatchObject({
      location: 'http://example.net:8080/:other',
    })
  })

  it('puts a placeholder in the query', () => {
    const rules = parse('/code/:code /redeem?code=:code&from=link 302')
    expect(match(rules, '/code/ABC')).toMatchObject({
      location: '/redeem?code=ABC&from=link',
    })
  })

  it("keeps the request's query, whose values win", () => {
    const rules = parse('/old /new?a=1&b=2#top 301')
    expect(match(rules, '/old', '?b=3&c=hello world')).toMatchObject({
      location: '/new?a=1&b=3&c=hello%20world#top',
    })
    expect(match(rules, '/old')).toMatchObject({
      location: '/new?a=1&b=2#top',
    })
  })

  it('serves a page with a 4xx status', () => {
    const rules = parse('/private/* /404.html 404\n/legal /451.html 451')
    expect(match(rules, '/private/x')).toStrictEqual({
      kind: 'serve',
      status: 404,
      path: '/404.html',
    })
    expect(match(rules, '/legal')).toMatchObject({ status: 451 })
  })

  it('drops the query of a rewrite target', () => {
    const rules = parse('/p/:id /photo.html?id=:id 200')
    expect(match(rules, '/p/9')).toMatchObject({ path: '/photo.html' })
  })

  it('compares decoded segments, case and all', () => {
    const rules = parse('/caf%C3%A9 /coffee')
    expect(match(rules, '/caf%C3%A9')).toBeDefined()
    expect(match(rules, '/CAF%C3%A9')).toBeUndefined()
  })

  it('answers nothing when no rule matches', () => {
    expect(match(parse('/a /b'), '/c')).toBeUndefined()
    expect(match([], '/c')).toBeUndefined()
  })
})

/**
 * The `_redirects` files of the spec's conformance fixtures,
 * `redirects-spa.car` and `redirects-query-params.car` in boxo's test data.
 *
 * @see https://github.com/ipfs/boxo/tree/main/gateway/testdata
 */
describe('the conformance fixtures', () => {
  it('serves index.html for every route of a single-page app', () => {
    const rules = parse(
      '# Map SPA routes to the main index HTML file.\n/* /index.html 200\n'
    )
    expect(match(rules, '/missing-page')).toStrictEqual({
      kind: 'serve',
      status: 200,
      path: '/index.html',
    })
  })

  it('merges static, placeholder, and request query parameters', () => {
    const rules = parse(
      [
        '# redirect to URL with some static query parameters',
        '/source1/* /target-file?static-query1=static-val1&static-query2=static-val2 301',
        '# redirect to URL where path segments are converted to query parameters',
        '/source2/:code/:name /target-file?code=:code&name=:name 301',
        '# catch-all redirect',
        '/source3/* https://example.net/target3/:splat 301',
      ].join('\n')
    )
    const query = (location: string | undefined) =>
      Object.fromEntries(new URL(location ?? '', 'http://x').searchParams)
    const first = match(
      rules,
      '/source1/source-sub-path1/source-sub-path2/',
      '?dynamic-query1=dynamic-val1&dynamic-query2=dynamic-val2'
    )
    expect(first?.kind === 'redirect' && first.location).toMatch(
      /^\/target-file\?/
    )
    expect(
      query(first?.kind === 'redirect' ? first.location : '')
    ).toStrictEqual({
      'static-query1': 'static-val1',
      'static-query2': 'static-val2',
      'dynamic-query1': 'dynamic-val1',
      'dynamic-query2': 'dynamic-val2',
    })
    const second = match(rules, '/source2/codeA/nameB/', '?dynamic-query1=v')
    expect(
      query(second?.kind === 'redirect' ? second.location : '')
    ).toStrictEqual({ code: 'codeA', name: 'nameB', 'dynamic-query1': 'v' })
    expect(match(rules, '/source3/a/b', '?q=1')).toStrictEqual({
      kind: 'redirect',
      status: 301,
      location: 'https://example.net/target3/a/b?q=1',
    })
  })
})
