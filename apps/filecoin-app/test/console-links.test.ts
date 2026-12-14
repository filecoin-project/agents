import assert from 'node:assert/strict'
import {
  grantLinkParams,
  verifyKeyAgreementKey,
} from '@filecoin-project/encryption/grant'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, it } from 'vitest'
import {
  parseRevokeLink,
  revokeSearchSchema,
  rewriteConsoleLink,
} from '../src/lib/console-links.ts'
import { parseSetupLink, setupSearchSchema } from '../src/lib/setup-request.ts'

const options = {
  consoleUrl: 'https://poc.filecoin.cloud',
  network: 'calibration',
  address: '0x000000000000000000000000000000000000dEaD',
} as const

/** Feed a CLI link through the router rewrite and check that only its path changes. */
function follow(href: string, pathname: string) {
  const original = new URL(href, options.consoleUrl)
  const result = rewriteConsoleLink({ url: new URL(original) })
  assert.equal(result.pathname, pathname)
  assert.equal(result.origin, original.origin)
  assert.equal(result.search, original.search)
  assert.equal(result.hash, original.hash)
  return Object.fromEntries(result.searchParams)
}

/** Read the CLI's setup parameters with the same schema as the dashboard. */
function setup(href: string) {
  const search = follow(href, '/dashboard/setup')
  return parseSetupLink(setupSearchSchema.parse(search))
}

describe('Filecoin Pay links from the CLI', () => {
  it('opens the dashboard without imposing a network', () => {
    const params = follow(
      '/console?utm_source=filecoin-cli&utm_medium=cli&utm_term=console&utm_content=human',
      '/dashboard'
    )
    assert.equal(params.utm_term, 'console')
    assert.equal(params.network, undefined)
  })

  it('preserves login scopes, lifetime and a URL-encoded name', () => {
    const name = 'CLI + agent & team'
    const request = setup(
      `/console/setup?network=calibration&approval=unlimited&authorize=${options.address}&scopes=createDataSet%2CaddPieces&name=CLI+%2B+agent+%26+team&days=7`
    )
    assert.ok(!('error' in request))
    assert.equal(request.network, options.network)
    assert.equal(request.unlimitedApproval, true)
    assert.deepEqual(request.sessionKey, {
      address: options.address.toLowerCase(),
      name,
      days: 7,
      scopes: ['createDataSet', 'addPieces'],
    })
  })

  it('distinguishes approval alone from a deposit with an exact target', () => {
    const approval = setup(
      '/console/setup?network=calibration&approval=unlimited'
    )
    assert.ok(!('error' in approval) && approval.approvalOnly)
    const request = setup(
      '/console/setup?network=calibration&approval=unlimited&deposit=0.000000000000000001&balance=2'
    )
    assert.ok(!('error' in request))
    assert.equal(request.approvalOnly, false)
    assert.equal(request.deposit, '0.000000000000000001')
    assert.equal(request.balance, '2')
  })

  it('accepts encrypted login and Grant-only links with a signed recipient', async () => {
    const sessionKey = generatePrivateKey()
    const { address } = privateKeyToAccount(sessionKey)
    for (const group of [undefined, 'team/reports']) {
      const grant = await grantLinkParams({ sessionKey, group })
      const params = new URLSearchParams({
        network: 'mainnet',
        approval: 'unlimited',
        authorize: address,
        ...grant,
      })
      if (!group) params.set('scopes', 'addPieces')
      const request = setup(`/console/setup?${params}`)
      assert.ok(!('error' in request))
      const key = request.sessionKey
      assert.ok(key?.keyAgreement)
      assert.deepEqual(key.scopes, group ? [] : ['addPieces'])
      assert.equal(key.keyAgreement.group, group)
      assert.equal(key.keyAgreement.maxDepth, 0)
      assert.equal(
        await verifyKeyAgreementKey(key.address, key.keyAgreement),
        true
      )
      assert.equal(
        await verifyKeyAgreementKey(options.address, key.keyAgreement),
        false
      )
    }
  })

  it('refuses partial Grants and explicit invalid scopes even on a funding request', async () => {
    const grant = await grantLinkParams({ sessionKey: generatePrivateKey() })
    const link = new URL('/console/setup', options.consoleUrl)
    link.search = new URLSearchParams({
      network: options.network,
      authorize: options.address,
      ...grant,
    }).toString()
    for (const field of ['pubkey', 'pubkeysig', 'node', 'maxdepth', 'scopes']) {
      const url = new URL(link)
      url.searchParams.set(field, '')
      url.searchParams.set('deposit', '1')
      assert.deepEqual(setup(url.href), {
        error: field === 'scopes' ? 'no-scopes' : 'bad-grant',
      })
    }
    assert.deepEqual(setup('/console/setup?network=mainnet&node=groupKey'), {
      error: 'not-an-address',
    })
  })

  it('reads the exact key and network to revoke and rejects invalid targets', () => {
    const params = follow(
      `/console/session-keys?revoke=${options.address.toLowerCase()}&network=calibration&utm_term=revoke`,
      '/dashboard/session-keys'
    )
    assert.deepEqual(parseRevokeLink(revokeSearchSchema.parse(params)), {
      address: options.address.toLowerCase(),
      network: options.network,
    })
    assert.equal(parseRevokeLink({}), null)
    assert.deepEqual(parseRevokeLink({ revoke: options.address }), {
      error: 'no-network',
    })
    assert.deepEqual(parseRevokeLink({ ...params, network: 'devnet' }), {
      error: 'no-network',
    })
    assert.deepEqual(parseRevokeLink({ ...params, revoke: '' }), {
      error: 'not-an-address',
    })
    assert.deepEqual(
      parseRevokeLink({
        ...params,
        revoke: options.address.replace('dEaD', 'DeAd'),
      }),
      { error: 'bad-checksum' }
    )
  })

  it('selects the dashboard page by path alone and leaves unrelated paths alone', () => {
    follow('/console/?deposit=1#fund', '/dashboard')
    follow('/console/session-keys?authorize=key', '/dashboard/session-keys')
    follow('/console/other', '/console/other')
    follow('/dashboard/setup', '/dashboard/setup')
    follow('/mainnet/session-keys', '/mainnet/session-keys')
  })
})
