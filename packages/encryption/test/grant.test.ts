import { decodeDelivery, encodeDelivery, publicKeyOf } from '@filoz/keysmith'
import { type Hex, recoverMessageAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { assert, describe, expect, test } from 'vitest'
import { EncryptionError, GrantError } from '../src/errors.ts'
import {
  GRANT_PREFIX,
  type GrantExpectations,
  type GrantLinkRequest,
  grantLinkParams,
  grantText,
  issueGrant,
  joinGrants,
  keyAgreementParams,
  openGrant,
  parseGrantLinkParams,
  precheckGrant,
  splitGrants,
  verifyKeyAgreementKey,
} from '../src/grant.ts'
import { fromBase64url } from '../src/internal/bytes.ts'
import { openSessionGrants } from '../src/keys.ts'
import {
  CALIBRATION_CHAIN_ID,
  FAR_FUTURE,
  GOLDEN_GRANT,
  GROUP_KEY,
  makeGrant,
  OTHER_SESSION_KEY,
  OWNER,
  PINNED_NOW,
  SESSION_ADDRESS,
  SESSION_KEY,
  STRANGER,
  STRANGER_KEY,
  V1_GRANT,
} from './fixtures/keys.ts'

const expected: GrantExpectations = {
  sessionKey: SESSION_KEY,
  walletAddress: OWNER.address,
  chainId: CALIBRATION_CHAIN_ID,
  now: PINNED_NOW,
}

/** Assert that opening `text` fails with `code`, and a message matching `message`. */
async function refuses(
  text: string | Promise<string>,
  code: string,
  message: RegExp,
  overrides: Partial<GrantExpectations> = {}
): Promise<void> {
  await expect(
    openGrant(await text, { ...expected, ...overrides })
  ).rejects.toSatisfy((error: unknown) => {
    assert.ok(error instanceof GrantError, String(error))
    assert.strictEqual(error.code, code)
    assert.match(error.message, message)
    return true
  })
}

describe('openGrant', () => {
  test("opens filecoin-pin's golden Grant", async () => {
    const opened = await openGrant(GOLDEN_GRANT, {
      ...expected,
      groupKeyId: GROUP_KEY,
    })

    assert.deepEqual(opened, {
      text: GOLDEN_GRANT,
      groupKeyId: GROUP_KEY,
      owner: OWNER.address,
      chainId: BigInt(CALIBRATION_CHAIN_ID),
      expires: FAR_FUTURE,
      commitment: 'v2.a4c02bfbffcdbff74b3e6601a6746d9c',
    })
    assert.ok(!('key' in opened), 'the key never leaves the call')
  })

  test('strips every whitespace character, so a wrapped paste opens', async () => {
    const wrapped = `  ${GOLDEN_GRANT.slice(0, 100)}\n${GOLDEN_GRANT.slice(100, 300)}\r\n\t${GOLDEN_GRANT.slice(300)} \n`
    assert.strictEqual((await openGrant(wrapped, expected)).text, GOLDEN_GRANT)
  })

  test('writes the delivery as fgr1_ and unpadded base64url', () => {
    assert.strictEqual(
      grantText(new Uint8Array([0xfb, 0xff])),
      `${GRANT_PREFIX}-_8`
    )
  })

  test('names what was pasted instead of a Grant', async () => {
    await refuses(
      'fak1_c2VjcmV0',
      'access-key-pasted',
      /This is an Access key, not a Grant/
    )
    await refuses(
      'https://viewer.example/#v1/bafyabc',
      'share-link-pasted',
      /share link, not a Grant/
    )
    await refuses(
      'viewer.example/#v1/bafyabc',
      'share-link-pasted',
      /share link/
    )
    await refuses(
      GOLDEN_GRANT.slice(GRANT_PREFIX.length),
      'not-a-grant',
      /a Grant starts with fgr1_/
    )
    await refuses('', 'no-grant', /No Grant given/)
  })

  test('refuses a truncated Grant, and padded or standard-alphabet base64', async () => {
    await refuses(
      GOLDEN_GRANT.slice(0, 200),
      'incomplete',
      /incomplete or corrupted; copy it again/
    )
    // A body of 4k + 1 characters has no decoding: text cut there is incomplete too.
    for (const cut of [
      `${GRANT_PREFIX}A`,
      GOLDEN_GRANT.slice(0, GRANT_PREFIX.length + 201),
    ])
      await refuses(cut, 'incomplete', /incomplete or corrupted/)
    await refuses(
      `${GOLDEN_GRANT}==`,
      'not-a-grant',
      /characters a Grant never has/
    )
    const body = GOLDEN_GRANT.slice(GRANT_PREFIX.length)
      .replaceAll('-', '+')
      .replaceAll('_', '/')
    await refuses(
      `${GRANT_PREFIX}${body}`,
      'not-a-grant',
      /characters a Grant never has/
    )
  })

  test('refuses a tampered Grant: the signature no longer verifies', async () => {
    const bytes =
      fromBase64url(GOLDEN_GRANT.slice(GRANT_PREFIX.length)) ?? new Uint8Array()
    const { chain, grant } = decodeDelivery(bytes)
    const tampered = grantText(
      encodeDelivery({ ...chain, expires: chain.expires - 1 }, grant)
    )
    await refuses(
      tampered,
      'does-not-verify',
      // Keysmith's code, never its message.
      /^The Grant does not verify \(KeysmithError \([a-z-]+\)\); copy it again/
    )
  })

  test('refuses a Grant for another session key, naming both', async () => {
    const other = privateKeyToAccount(OTHER_SESSION_KEY).address
    await refuses(
      GOLDEN_GRANT,
      'wrong-session-key',
      new RegExp(
        `another session key \\(${SESSION_ADDRESS}\\), not this one \\(${other}\\)`
      ),
      { sessionKey: OTHER_SESSION_KEY }
    )
    await refuses(
      makeGrant({ sessionKey: OTHER_SESSION_KEY }),
      'wrong-session-key',
      /another session key/
    )
  })

  test('refuses an expired Grant', async () => {
    await refuses(
      makeGrant({ expires: PINNED_NOW - 1 }),
      'expired',
      /expired at 2025-12-31T23:59:59\.000Z/
    )
    await refuses(GOLDEN_GRANT, 'expired', /expired/, { now: FAR_FUTURE })
  })

  test('refuses a Grant from another owner', async () => {
    await refuses(
      GOLDEN_GRANT,
      'wrong-owner',
      new RegExp(`from wallet ${OWNER.address}, not ${STRANGER.address}`),
      {
        walletAddress: STRANGER.address,
      }
    )
    await refuses(
      makeGrant({ ownerKey: STRANGER_KEY }),
      'wrong-owner',
      /from wallet/
    )
  })

  test('refuses malformed expectations without leaking them', async () => {
    const pasted = `0x${'ab'.repeat(32)}`
    await expect(
      openGrant(GOLDEN_GRANT, { ...expected, walletAddress: pasted })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof EncryptionError &&
        error.code === 'bad-address' &&
        !error.message.includes(pasted)
    )
    await expect(
      openGrant(GOLDEN_GRANT, { ...expected, chainId: 0 })
    ).rejects.toMatchObject({
      name: 'GrantError',
      code: 'bad-chain-id',
    })
    await expect(
      openGrant(GOLDEN_GRANT, { ...expected, groupKeyId: pasted })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof GrantError &&
        error.code === 'bad-group-key' &&
        !error.message.includes(pasted)
    )
    await expect(
      openGrant(GOLDEN_GRANT, { ...expected, now: Number.NaN })
    ).rejects.toThrow(RangeError)
    const zeroKey = `0x${'00'.repeat(32)}` as Hex
    const refused = (error: unknown): boolean =>
      error instanceof GrantError &&
      error.code === 'bad-session-key' &&
      !error.message.includes(zeroKey)
    await expect(
      openGrant(GOLDEN_GRANT, { ...expected, sessionKey: zeroKey })
    ).rejects.toSatisfy(refused)
    expect(() => precheckGrant('not a grant', zeroKey, PINNED_NOW)).toThrow(
      expect.toSatisfy(refused)
    )
    await expect(keyAgreementParams(zeroKey)).rejects.toSatisfy(refused)
    await expect(
      openSessionGrants({
        sessionKey: zeroKey,
        walletAddress: OWNER.address,
        groupKeyId: GROUP_KEY,
        grants: [GOLDEN_GRANT],
      })
    ).rejects.toSatisfy(refused)
  })

  test('refuses a Grant for another network', async () => {
    await refuses(
      GOLDEN_GRANT,
      'wrong-network',
      /another network \(chain id 314159, not 314\)/,
      { chainId: 314 }
    )
    await refuses(
      makeGrant({ chainId: 314 }),
      'wrong-network',
      /chain id 314, not 314159/
    )
  })

  test('refuses a Grant for another group key than the saved one', async () => {
    const other = `0x${'ab'.repeat(16)}`
    await refuses(
      GOLDEN_GRANT,
      'wrong-group-key',
      new RegExp(`group key ${GROUP_KEY}, but the saved group key is ${other}`),
      {
        groupKeyId: other,
      }
    )
  })

  test('opens a Grant for a group, not only the whole group key', async () => {
    const opened = await openGrant(await makeGrant({ group: 'team' }), {
      ...expected,
      now: undefined,
    })
    assert.strictEqual(opened.group, 'team')
  })

  test('refuses a format 1 Grant as such, not as corrupted', async () => {
    await refuses(
      V1_GRANT,
      'format-1',
      /keysmith 0\.1\.0 \(format 1\).* Get a new Grant/
    )
  })

  test('precheck catches the session key and the expiry without the network', () => {
    expect(() =>
      precheckGrant(GOLDEN_GRANT, OTHER_SESSION_KEY, PINNED_NOW)
    ).toThrow(/another session key/)
    expect(() => precheckGrant(GOLDEN_GRANT, SESSION_KEY, FAR_FUTURE)).toThrow(
      /expired/
    )
    precheckGrant(GOLDEN_GRANT, SESSION_KEY, PINNED_NOW)
  })
})

describe('stored Grants', () => {
  test('join with commas and split back, dropping whitespace and empty entries', () => {
    assert.strictEqual(joinGrants(['fgr1_a', 'fgr1_b']), 'fgr1_a,fgr1_b')
    assert.deepEqual(splitGrants(' fgr1_a ,\n,fgr1_\nb,'), ['fgr1_a', 'fgr1_b'])
  })
})

describe('the console link contract', () => {
  test("keyAgreementParams is the session key's public key, signed by the session key", async () => {
    const { pubkey, pubkeysig } = await keyAgreementParams(SESSION_KEY)

    assert.strictEqual(pubkey, publicKeyOf(SESSION_KEY).toLowerCase())
    assert.match(pubkey, /^0x04[0-9a-f]{128}$/)
    assert.match(pubkeysig, /^0x[0-9a-f]{130}$/)
    const signer = await recoverMessageAddress({
      message: `Keysmith key agreement key: ${pubkey}`,
      signature: pubkeysig,
    })
    assert.strictEqual(signer, SESSION_ADDRESS)
    assert.strictEqual(
      await verifyKeyAgreementKey(SESSION_ADDRESS, { pubkey, pubkeysig }),
      true
    )
    assert.strictEqual(
      await verifyKeyAgreementKey(STRANGER.address, { pubkey, pubkeysig }),
      false
    )
  })

  test('grantLinkParams names the node and maxdepth as the console reads them', async () => {
    const whole = await grantLinkParams({ sessionKey: SESSION_KEY })
    assert.deepEqual(Object.keys(whole), [
      'pubkey',
      'pubkeysig',
      'node',
      'maxdepth',
    ])
    assert.strictEqual(whole.node, 'groupKey')
    // Always written, so the console's default of 7 never applies.
    assert.strictEqual(whole.maxdepth, '0')
    const group = await grantLinkParams({
      sessionKey: SESSION_KEY,
      group: 'finance/clerks',
      maxDepth: 0,
    })
    assert.strictEqual(group.node, 'group:finance/clerks')
    assert.strictEqual(group.maxdepth, '0')
    await expect(
      grantLinkParams({ sessionKey: SESSION_KEY, maxDepth: 8 })
    ).rejects.toMatchObject({ code: 'bad-maxdepth' })
    await expect(
      grantLinkParams({ sessionKey: SESSION_KEY, group: 'a//b' })
    ).rejects.toMatchObject({ code: 'bad-group' })
  })

  test('issueGrant refuses a key-agreement key the bearer did not sign', async () => {
    const { pubkey, pubkeysig } = await keyAgreementParams(OTHER_SESSION_KEY)
    await expect(
      issueGrant({
        owner: OWNER,
        groupKeyId: GROUP_KEY,
        chainId: CALIBRATION_CHAIN_ID,
        bearer: SESSION_ADDRESS,
        pubkey,
        pubkeysig,
        expires: FAR_FUTURE,
      })
    ).rejects.toMatchObject({ code: 'bad-pubkeysig' })
  })

  test('issueGrant validates inputs before asking the wallet to sign', async () => {
    const { pubkey, pubkeysig } = await keyAgreementParams(SESSION_KEY)
    let signatures = 0
    const owner = {
      address: OWNER.address,
      signTypedData: (args: Parameters<typeof OWNER.signTypedData>[0]) => {
        signatures++
        return OWNER.signTypedData(args)
      },
    }
    const base = {
      owner,
      groupKeyId: GROUP_KEY,
      chainId: CALIBRATION_CHAIN_ID,
      bearer: SESSION_ADDRESS,
      pubkey,
      pubkeysig,
      expires: FAR_FUTURE,
    }
    await expect(
      issueGrant({ ...base, pubkey: pubkey.slice(0, 68) as never })
    ).rejects.toMatchObject({ code: 'bad-pubkey' })
    await expect(
      issueGrant({ ...base, expires: Math.floor(Date.now() / 1000) - 60 })
    ).rejects.toMatchObject({ code: 'bad-expires' })
    await expect(
      issueGrant({ ...base, groupKeyId: '0x1234' as never })
    ).rejects.toMatchObject({ code: 'bad-group-key' })
    await expect(issueGrant({ ...base, chainId: 0 })).rejects.toMatchObject({
      code: 'bad-chain-id',
    })
    const pasted = `0x${'ab'.repeat(32)}`
    await expect(
      issueGrant({ ...base, bearer: pasted as never })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof EncryptionError &&
        error.code === 'bad-address' &&
        !error.message.includes(pasted)
    )
    await expect(
      issueGrant({ ...base, commitment: `v1.${'11'.repeat(16)}` })
    ).rejects.toMatchObject({ code: 'format-1' })
    await expect(
      issueGrant({ ...base, commitment: 'v2.b' })
    ).rejects.toMatchObject({
      code: 'bad-commitment',
    })
    assert.strictEqual(signatures, 0)
  })

  test("issueGrant turns a wallet's or Keysmith's error into issue-failed with its cause", async () => {
    const { pubkey, pubkeysig } = await keyAgreementParams(SESSION_KEY)
    const refused = new Error('User rejected the request')
    const base = {
      groupKeyId: GROUP_KEY,
      chainId: CALIBRATION_CHAIN_ID,
      bearer: SESSION_ADDRESS,
      pubkey,
      pubkeysig,
      expires: FAR_FUTURE,
    }
    await expect(
      issueGrant({
        ...base,
        owner: {
          address: OWNER.address,
          signTypedData: () => Promise.reject(refused),
        },
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof EncryptionError &&
        error.code === 'issue-failed' &&
        error.cause === refused
    )
    // A well-formed commitment the owner's key doesn't match.
    await expect(
      issueGrant({
        ...base,
        owner: OWNER,
        commitment: `v2.${'00'.repeat(16)}`,
      })
    ).rejects.toMatchObject({ name: 'EncryptionError', code: 'issue-failed' })
  })

  test('parseGrantLinkParams reads what grantLinkParams writes', async () => {
    const written = await grantLinkParams({
      sessionKey: SESSION_KEY,
      group: 'finance/clerks',
      maxDepth: 2,
    })
    const read = parseGrantLinkParams(new URLSearchParams(written))
    expect(read).toStrictEqual({
      pubkey: written.pubkey,
      pubkeysig: written.pubkeysig,
      group: 'finance/clerks',
      maxDepth: 2,
    })
    assert.strictEqual(
      await verifyKeyAgreementKey(SESSION_ADDRESS, read as GrantLinkRequest),
      true
    )
    assert.strictEqual(
      parseGrantLinkParams(new URLSearchParams('network=x')),
      undefined
    )
    const { maxdepth: _, ...noDepth } = written
    assert.strictEqual(
      parseGrantLinkParams(new URLSearchParams(noDepth))?.maxDepth,
      0
    )
  })

  test('parseGrantLinkParams refuses what the console refuses', async () => {
    const good = await grantLinkParams({ sessionKey: SESSION_KEY })
    const refuses = (change: Record<string, string>, code: string) =>
      expect(() =>
        parseGrantLinkParams(new URLSearchParams({ ...good, ...change }))
      ).toThrow(
        expect.toSatisfy(
          (error: unknown) => error instanceof GrantError && error.code === code
        )
      )
    refuses({ pubkey: '0x02' }, 'bad-pubkey')
    refuses({ pubkeysig: '0x12' }, 'bad-pubkeysig')
    refuses({ node: 'keyspace' }, 'old-cli')
    refuses({ node: 'scope:a' }, 'old-cli')
    refuses({ node: 'group:a//b' }, 'bad-group')
    refuses({ node: 'piece:x' }, 'bad-node')
    for (const depth of ['8', '07', '7.0', ' 7', ''])
      refuses({ maxdepth: depth }, 'bad-maxdepth')
  })

  test('issueGrant takes a bigint expiry and a null commitment, as the console passes them', async () => {
    const { pubkey, pubkeysig } = await keyAgreementParams(SESSION_KEY)
    const text = await issueGrant({
      owner: OWNER,
      groupKeyId: GROUP_KEY,
      commitment: null,
      chainId: CALIBRATION_CHAIN_ID,
      bearer: SESSION_ADDRESS,
      pubkey,
      pubkeysig,
      expires: BigInt(FAR_FUTURE),
    })
    const info = await openGrant(text, {
      sessionKey: SESSION_KEY,
      walletAddress: OWNER.address,
      chainId: CALIBRATION_CHAIN_ID,
    })
    assert.strictEqual(info.expires, FAR_FUTURE)
    await expect(
      issueGrant({
        owner: OWNER,
        groupKeyId: GROUP_KEY,
        chainId: CALIBRATION_CHAIN_ID,
        bearer: SESSION_ADDRESS,
        pubkey,
        pubkeysig,
        expires: FAR_FUTURE,
        maxDepth: 8,
      })
    ).rejects.toMatchObject({ code: 'bad-maxdepth' })
  })
})
