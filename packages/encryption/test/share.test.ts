import { equalCidBytes, parseCid, toCidV0 } from '@filecoin-project/unixfs/cid'
import {
  decodeGrant,
  delegateClaim,
  deriveGroupKey,
  encodeDelivery,
  encodeGrant,
  grantDescriptor,
  keyForEnvelope,
  newSalt,
  openDelivery,
  type PieceMetadata,
  pieceMetadata,
  pieceNode,
  publicKeyOf,
  rootClaim,
  wrapTo,
} from '@filoz/keysmith'
import { bytesToHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { assert, describe, expect, test } from 'vitest'
import type { Credentials } from '../src/envelope.ts'
import { EncryptionError, ShareLinkError } from '../src/errors.ts'
import { decodeGrantText } from '../src/grant.ts'
import {
  accessKeyText,
  createShare,
  FILECOIN_VIEWER_URL,
  formatShareLink,
  isSafeViewerUrl,
  looksLikeShareLink,
  normalizeViewerUrl,
  parseAccessKey,
  parseShareLink,
  shareKey,
  shareKeyResolver,
  shareOwner,
} from '../src/share.ts'
import { isLoopbackHost } from '../src/utils.ts'
import {
  CALIBRATION_CHAIN_ID,
  FAR_FUTURE,
  GOLDEN_GRANT,
  GROUP_KEY,
  makeGrant,
  OWNER,
  SESSION_KEY,
  STRANGER,
} from './fixtures/keys.ts'
import { fixture, LIVE } from './helpers.ts'

const ROOT = parseCid(
  'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
)
const VIEWER = 'https://viewer.test/'

/** filecoin-pin's pinned share links; see fixtures/filecoin-pin/NOTICE.md. */
const vectors = JSON.parse(
  new TextDecoder().decode(await fixture('share-link-vectors.json'))
) as {
  labels: PieceMetadata
  pieceKey: Hex
  opening: { name: string; link: string; accessKey?: string }[]
}

const labelsFor = (group?: string): PieceMetadata =>
  pieceMetadata(
    { owner: OWNER.address, groupKeyId: GROUP_KEY },
    { salt: newSalt(), ...(group != null && { group }) }
  )

/** The upload's key as the owner derives it: what every share must open to. */
async function ownerPieceKey(labels: PieceMetadata): Promise<Hex> {
  const { groupKey } = await deriveGroupKey(OWNER, {
    owner: OWNER.address,
    groupKeyId: GROUP_KEY,
  })
  return bytesToHex(keyForEnvelope(groupKey, labels))
}

/** Open a link as a recipient would, and return the key it gives for `labels`. */
async function openLink(
  link: string,
  accessKey: string | undefined,
  labels: PieceMetadata
): Promise<Hex> {
  const parsed = parseShareLink(link)
  return bytesToHex(
    // Called without a signal, as for a range read: this is what keeps that call typechecked.
    await shareKeyResolver(
      parsed,
      shareKey(parsed, accessKey)
    )({
      appMetadata: labels,
    } as never)
  )
}

const session = async (group?: string): Promise<Credentials> => ({
  session: {
    sessionKey: SESSION_KEY,
    walletAddress: OWNER.address,
    chainId: CALIBRATION_CHAIN_ID,
    groupKeyId: GROUP_KEY,
    grants: [group == null ? GOLDEN_GRANT : await makeGrant({ group })],
  },
})

describe('pinned share links', () => {
  // Expected values computed independently in filecoin-pin's tests.
  const PAYLOAD = new Uint8Array([0x83, 1, 2, 3])
  const KEY = bytesToHex(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
  const FRAGMENT = `${VIEWER}#v1/${ROOT}&d=gwECAw`

  test('formats and parses both link forms exactly', () => {
    for (const [accessKey, link] of [
      [undefined, FRAGMENT],
      [KEY, `${FRAGMENT}&k=fak1_AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA`],
    ] as const) {
      assert.strictEqual(
        formatShareLink(VIEWER, ROOT, PAYLOAD, accessKey),
        link
      )
      const parsed = parseShareLink(link)
      assert.ok(equalCidBytes(parsed.rootCid, ROOT))
      assert.deepEqual(parsed.payload, PAYLOAD)
      assert.strictEqual(parsed.accessKey, accessKey)
    }
  })

  test("the vector labels derive filecoin-pin's pinned piece key", async () => {
    assert.strictEqual(await ownerPieceKey(vectors.labels), vectors.pieceKey)
  })

  for (const vector of vectors.opening) {
    test(`"${vector.name}" opens to the pinned piece key`, async () => {
      assert.strictEqual(
        await openLink(vector.link, vector.accessKey, vectors.labels),
        vectors.pieceKey
      )
      const parsed = parseShareLink(vector.link)
      assert.strictEqual(
        await shareOwner(parsed, shareKey(parsed, vector.accessKey)),
        OWNER.address
      )
    })
  }
})

describe('createShare', () => {
  for (const [who, sender] of [
    ['the owner', async () => ({ owner: OWNER }) as Credentials],
    ['a session key', () => session()],
  ] as const) {
    for (const mode of ['open', 'restricted'] as const) {
      test(`${who} makes an ${mode} link that opens to the upload's key`, async () => {
        const labels = labelsFor()
        const share = await createShare({
          sender: await sender(),
          rootCid: ROOT,
          labels,
          mode,
          viewer: VIEWER,
        })
        assert.ok(share.link.startsWith(`${VIEWER}#v1/${ROOT}&d=`))
        assert.strictEqual(share.link.includes('&k=fak1_'), mode === 'open')
        assert.strictEqual(share.accessKey != null, mode === 'restricted')
        assert.strictEqual(
          await openLink(share.link, share.accessKey, labels),
          await ownerPieceKey(labels)
        )
      })
    }
  }

  test('with the recorded commitment the owner wallet signs once', async () => {
    const labels = labelsFor()
    const { commitment } = await deriveGroupKey(OWNER, {
      owner: OWNER.address,
      groupKeyId: GROUP_KEY,
    })
    let signatures = 0
    const counting = {
      address: OWNER.address,
      signTypedData: (args: Parameters<typeof OWNER.signTypedData>[0]) => {
        signatures++
        return OWNER.signTypedData(args)
      },
    }
    const share = await createShare({
      sender: { owner: counting },
      rootCid: ROOT,
      labels,
      mode: 'open',
      viewer: VIEWER,
      commitment,
    })
    assert.strictEqual(signatures, 1)
    assert.strictEqual(
      await openLink(share.link, undefined, labels),
      await ownerPieceKey(labels)
    )
    await expect(
      createShare({
        sender: { owner: counting },
        rootCid: ROOT,
        labels,
        mode: 'open',
        commitment: `v2.${'0'.repeat(32)}`,
      })
    ).rejects.toMatchObject({ code: 'share-failed' })
  })

  test('a session key shares only uploads a Grant reaches', async () => {
    await expect(
      createShare({
        sender: await session('team'),
        rootCid: ROOT,
        labels: labelsFor('other'),
        mode: 'open',
      })
    ).rejects.toMatchObject({ code: 'no-grant-for-group' })
    const share = await createShare({
      sender: await session('team'),
      rootCid: ROOT,
      labels: labelsFor('team/x'),
      mode: 'open',
    })
    assert.ok(share.link.startsWith(`${FILECOIN_VIEWER_URL}#v1/`))
  })

  test('the owner shares an upload with no foc/own, as filecoin-pin does', async () => {
    const labels = labelsFor()
    const { 'foc/own': _owner, ...unnamed } = labels
    const share = await createShare({
      sender: { owner: OWNER },
      rootCid: ROOT,
      labels: unnamed as never,
      mode: 'open',
      viewer: VIEWER,
    })
    assert.strictEqual(
      await openLink(share.link, undefined, labels),
      await ownerPieceKey(labels)
    )
  })

  test("a wallet's own error is share-failed with its cause, and a bad address is refused before signing", async () => {
    const refused = new Error('User rejected the request')
    await expect(
      createShare({
        sender: {
          owner: {
            address: OWNER.address,
            signTypedData: () => Promise.reject(refused),
          },
        },
        rootCid: ROOT,
        labels: labelsFor(),
        mode: 'open',
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof EncryptionError &&
        error.code === 'share-failed' &&
        error.cause === refused
    )
    let signatures = 0
    const { 'foc/own': _owner, ...unnamed } = labelsFor()
    await expect(
      createShare({
        sender: {
          owner: {
            address: '0xnotanaddress' as never,
            signTypedData: () => {
              signatures++
              return Promise.reject(refused)
            },
          },
        },
        rootCid: ROOT,
        labels: unnamed as never,
        mode: 'open',
      })
    ).rejects.toMatchObject({ code: 'bad-address' })
    assert.strictEqual(signatures, 0)
  })

  test('another wallet cannot share the upload', async () => {
    await expect(
      createShare({
        sender: { owner: STRANGER },
        rootCid: ROOT,
        labels: labelsFor(),
        mode: 'open',
      })
    ).rejects.toMatchObject({
      code: 'not-owner',
    })
  })

  test('a share opens only its own upload, and only with its own Access key', async () => {
    const labels = labelsFor()
    const { link, accessKey } = await createShare({
      sender: { owner: OWNER },
      rootCid: ROOT,
      labels,
      mode: 'restricted',
    })
    await expect(openLink(link, accessKey, labelsFor())).rejects.toMatchObject({
      code: 'other-upload',
    })
    await expect(
      openLink(link, accessKeyText(generatePrivateKey()), labels)
    ).rejects.toMatchObject({ code: 'wrong-access-key' })
    expect(() => shareKey(parseShareLink(link), undefined)).toThrow(
      expect.objectContaining({
        code: 'needs-access-key',
      })
    )
  })
})

describe('share link text', () => {
  const link = formatShareLink(VIEWER, ROOT, new Uint8Array([0x83]))

  test('refuses a wrong paste with a specific error', () => {
    const refuses = (fn: () => unknown, code: string) =>
      expect(fn).toThrow(
        expect.toSatisfy(
          (error: unknown) =>
            error instanceof ShareLinkError && error.code === code
        )
      )
    refuses(() => parseShareLink('fak1_AQID'), 'access-key-pasted')
    refuses(() => parseShareLink(GOLDEN_GRANT), 'grant-pasted')
    refuses(
      () => parseShareLink('https://viewer.test/#v2/x'),
      'not-a-share-link'
    )
    refuses(() => parseShareLink(`${VIEWER}#v1/nope&d=gw`), 'bad-cid')
    refuses(() => parseShareLink(`${link}&x=1`), 'bad-part')
    refuses(() => parseShareLink(`${link}&d=gw`), 'bad-part')
    refuses(() => parseShareLink(`${VIEWER}#v1/${ROOT}`), 'incomplete')
    refuses(() => parseShareLink(`${VIEWER}#v1/${ROOT}&d=a+b`), 'bad-part')
    refuses(() => parseAccessKey(link), 'share-link-pasted')
    refuses(() => parseAccessKey(GOLDEN_GRANT), 'grant-pasted')
    refuses(() => parseAccessKey('nope'), 'not-an-access-key')
    refuses(() => parseAccessKey('fak1_AQID'), 'incomplete')
  })

  test('accessKeyText refuses what parseAccessKey refuses, naming no value', () => {
    for (const key of [
      '0xzz',
      '0x01',
      `0x${'00'.repeat(32)}`,
      `xx${'11'.repeat(32)}`,
    ])
      expect(() => accessKeyText(key as Hex)).toThrow(
        expect.toSatisfy(
          (error: unknown) =>
            error instanceof ShareLinkError &&
            error.code === 'wrong-access-key' &&
            !error.message.includes(key.slice(2, 8))
        )
      )
  })

  test('never echoes a malformed part, which may be an Access key', () => {
    const key = accessKeyText(generatePrivateKey())
    const mangled = `${link}&k${key}`
    expect(() => parseShareLink(mangled)).toThrow(
      expect.toSatisfy(
        (error: unknown) =>
          error instanceof ShareLinkError &&
          error.code === 'bad-part' &&
          !error.message.includes(key.slice(5, 20))
      )
    )
  })

  test('strips whitespace from a wrapped paste', () => {
    const key = generatePrivateKey()
    const open = formatShareLink(VIEWER, ROOT, new Uint8Array([1, 2]), key)
    assert.strictEqual(
      parseShareLink(` ${open.slice(0, 30)}\n${open.slice(30)} `).accessKey,
      key
    )
    assert.strictEqual(parseAccessKey(` ${accessKeyText(key)}\n`), key)
  })
})

describe('the viewer grammar', () => {
  const link = formatShareLink(VIEWER, ROOT, new Uint8Array([0x83]))
  const refuses = (text: string, code: string) =>
    expect(() => parseShareLink(text)).toThrow(
      expect.toSatisfy(
        (error: unknown) =>
          error instanceof ShareLinkError && error.code === code
      )
    )

  test('writes only links it reads back', () => {
    const v0 = formatShareLink(VIEWER, toCidV0(ROOT), new Uint8Array([0x83]))
    assert.ok(equalCidBytes(parseShareLink(v0).rootCid, ROOT))
    expect(() => formatShareLink(VIEWER, ROOT, new Uint8Array(6145))).toThrow(
      expect.toSatisfy(
        (error: unknown) =>
          error instanceof ShareLinkError && error.code === 'bad-part'
      )
    )
    const fails = (fn: () => unknown, code: string) =>
      expect(fn).toThrow(
        expect.toSatisfy(
          (error: unknown) =>
            error instanceof ShareLinkError && error.code === code
        )
      )
    fails(() => formatShareLink(VIEWER, ROOT, new Uint8Array(0)), 'bad-part')
    const bytes = new Uint8Array([0x83])
    fails(
      () => formatShareLink(VIEWER, ROOT, bytes, '0x1234'),
      'wrong-access-key'
    )
    // Zero is 32 bytes but not a secp256k1 private key.
    const zero = `0x${'00'.repeat(32)}` as Hex
    fails(() => formatShareLink(VIEWER, ROOT, bytes, zero), 'wrong-access-key')
  })

  test('refuses what the viewer refuses', () => {
    const key = generatePrivateKey()
    const open = formatShareLink(VIEWER, ROOT, new Uint8Array([0x83]), key)
    const [base, fragment] = open.split('#') as [string, string]
    const [cid, d, k] = fragment.split('&')
    refuses(`${base}#${cid}&${k}&${d}`, 'bad-part')
    refuses(`${VIEWER}#v1/${toCidV0(ROOT)}&d=gw`, 'bad-cid')
    refuses(`${VIEWER}#v1/${ROOT.toString().toUpperCase()}&d=gw`, 'bad-cid')
    // `gx` decodes to the same byte as `gw`, with stray bits.
    refuses(`${VIEWER}#v1/${ROOT}&d=gx`, 'bad-part')
    refuses(`${VIEWER}#v1/${ROOT}&d=${'A'.repeat(8193)}`, 'bad-part')
    refuses(`${link}&k=fak1_${'A'.repeat(43)}`, 'wrong-access-key')
    assert.strictEqual(parseShareLink(open).accessKey, key)
  })
})

describe('Delivery shares', () => {
  /** Build a Delivery share: either a root claim or narrowed from `group`. */
  async function deliveryShare(
    labels: PieceMetadata,
    options: {
      expires?: number
      now?: number
      bearer?: Hex
      group?: string
    } = {}
  ) {
    const T = generatePrivateKey()
    const bearer = privateKeyToAccount(options.bearer ?? T).address
    const ref = { owner: OWNER.address, groupKeyId: GROUP_KEY }
    const node = pieceNode(labels)
    let chain: Awaited<ReturnType<typeof rootClaim>>['chain']
    let nodeKey: Uint8Array
    if (options.group == null) {
      const { groupKey } = await deriveGroupKey(OWNER, ref)
      ;({ chain, nodeKey } = await rootClaim(OWNER, {
        ...ref,
        chainId: BigInt(CALIBRATION_CHAIN_ID),
        groupKey,
        node,
        bearer,
        maxDepth: 0,
        expires: options.expires ?? FAR_FUTURE,
        piece: labels,
        ...(options.now != null && { now: options.now }),
      }))
    } else {
      const { bytes } = decodeGrantText(
        await makeGrant({ group: options.group, maxDepth: 1 })
      )
      const held = await openDelivery(SESSION_KEY, bytes)
      ;({ chain, nodeKey } = await delegateClaim(
        privateKeyToAccount(SESSION_KEY),
        held.chain,
        {
          parentKey: held.key,
          node,
          bearer,
          maxDepth: 0,
          piece: labels,
        }
      ))
    }
    const grant = await wrapTo(
      publicKeyOf(T),
      nodeKey,
      grantDescriptor(ref, node)
    )
    return { chain, grant, payload: encodeDelivery(chain, grant), T }
  }

  test('opens a valid Delivery, names its owner, cancels cleanly, and rejects unlabeled envelopes', async () => {
    const labels = labelsFor()
    const { payload, T } = await deliveryShare(labels)
    const link = formatShareLink(VIEWER, ROOT, payload, T)
    const parsed = parseShareLink(link)
    assert.strictEqual(
      await openLink(link, undefined, labels),
      await ownerPieceKey(labels)
    )
    assert.strictEqual(await shareOwner(parsed, T), OWNER.address)

    const cancelled = new AbortController()
    const pending = shareKeyResolver(parsed, T)(
      { appMetadata: labels } as never,
      cancelled.signal
    )
    cancelled.abort()
    await expect(async () => pending).rejects.toMatchObject({
      name: 'AbortError',
    })

    await expect(
      (async () =>
        shareKeyResolver(parsed, T)({ appMetadata: {} } as never, LIVE))()
    ).rejects.toMatchObject({ code: 'not-encrypted' })
  })

  test('refuses an expired Delivery', async () => {
    const labels = labelsFor()
    const past = Math.floor(Date.now() / 1000) - 3600
    const { payload, T } = await deliveryShare(labels, {
      expires: past + 60,
      now: past,
    })
    const link = formatShareLink(VIEWER, ROOT, payload, T)
    await expect(openLink(link, undefined, labels)).rejects.toMatchObject({
      code: 'share-expired',
    })
    await expect(shareOwner(parseShareLink(link), T)).rejects.toMatchObject({
      code: 'share-expired',
    })
  })

  test('opens a narrowed group Delivery and checks it before download in shareOwner', async () => {
    const labels = labelsFor('team')
    const { chain, grant, payload, T } = await deliveryShare(labels, {
      group: 'team',
    })
    const link = formatShareLink(VIEWER, ROOT, payload, T)
    assert.strictEqual(
      await openLink(link, undefined, labels),
      await ownerPieceKey(labels)
    )
    assert.strictEqual(await shareOwner(parseShareLink(link), T), OWNER.address)
    await expect(
      openLink(link, undefined, labelsFor('team'))
    ).rejects.toMatchObject({
      code: 'other-upload',
    })

    const [root, leaf] = chain.links
    assert.ok(root != null && leaf != null)
    const forged = encodeDelivery(
      { ...chain, links: [root, { ...leaf, maxDepth: 1 }] },
      grant
    )
    await expect(
      shareOwner(parseShareLink(formatShareLink(VIEWER, ROOT, forged)), T)
    ).rejects.toMatchObject({ code: 'damaged-link' })
    await expect(
      shareOwner(parseShareLink(link), generatePrivateKey())
    ).rejects.toMatchObject({ code: 'wrong-access-key' })
  })

  test('refuses wrong bearer, non-Grant, wide groupKey, and tampered payloads', async () => {
    const labels = labelsFor()
    const other = await deliveryShare(labels, { bearer: generatePrivateKey() })
    await expect(
      openLink(
        formatShareLink(VIEWER, ROOT, other.payload, other.T),
        undefined,
        labels
      )
    ).rejects.toMatchObject({ code: 'wrong-access-key' })

    const good = await deliveryShare(labels)
    const [root] = good.chain.links
    assert.ok(root != null)
    const forged = encodeDelivery(
      { ...good.chain, links: [{ ...root, maxDepth: 3 }] },
      good.grant
    )
    await expect(
      openLink(formatShareLink(VIEWER, ROOT, forged, good.T), undefined, labels)
    ).rejects.toMatchObject({ code: 'damaged-link' })

    const T = generatePrivateKey()
    await expect(
      openLink(
        formatShareLink(VIEWER, ROOT, new Uint8Array([1, 2]), T),
        undefined,
        labels
      )
    ).rejects.toMatchObject({ code: 'damaged-link' })
    const ref = { owner: OWNER.address, groupKeyId: GROUP_KEY }
    const { groupKey } = await deriveGroupKey(OWNER, ref)
    const wide = encodeGrant(
      await wrapTo(publicKeyOf(T), groupKey, grantDescriptor(ref, 'groupKey'))
    )
    await expect(
      openLink(formatShareLink(VIEWER, ROOT, wide, T), undefined, labels)
    ).rejects.toMatchObject({ code: 'damaged-link' })
    const { link, accessKey } = await createShare({
      sender: { owner: OWNER },
      rootCid: ROOT,
      labels,
      mode: 'restricted',
    })
    const parsed = parseShareLink(link)
    const key = shareKey(parsed, accessKey)
    const offCurve = encodeGrant({
      ...decodeGrant(parsed.payload),
      epk: `0x04${'ff'.repeat(64)}`,
    })
    await expect(
      shareOwner(
        parseShareLink(formatShareLink(VIEWER, ROOT, offCurve, key)),
        key
      )
    ).rejects.toMatchObject({ code: 'damaged-link' })
  })

  test('refuses a Delivery or plain Grant for another upload', async () => {
    const labels = labelsFor()
    const { payload, T } = await deliveryShare(labels)
    await expect(
      openLink(
        formatShareLink(VIEWER, ROOT, payload, T),
        undefined,
        labelsFor()
      )
    ).rejects.toMatchObject({ code: 'other-upload' })
    const { link, accessKey } = await createShare({
      sender: { owner: OWNER },
      rootCid: ROOT,
      labels,
      mode: 'restricted',
    })
    const sameSalt = pieceMetadata(
      { owner: OWNER.address, groupKeyId: `0x${'ab'.repeat(16)}` },
      { salt: (labels as unknown as { 'foc/salt': never })['foc/salt'] }
    )
    await expect(openLink(link, accessKey, sameSalt)).rejects.toMatchObject({
      code: 'other-upload',
      message: 'This share is for another upload',
    })
  })
})

describe('Access keys', () => {
  test('an Access key with nothing after its prefix is incomplete', () => {
    expect(() => parseAccessKey('fak1_')).toThrow(
      expect.objectContaining({ code: 'incomplete' })
    )
  })
})

describe('viewer URL safety and share link detection', () => {
  test('normalizeViewerUrl and isSafeViewerUrl accept https and loopback http, strip fragments, and encode spaces', () => {
    assert.strictEqual(
      normalizeViewerUrl('https://viewer.test/my app#old'),
      'https://viewer.test/my%20app'
    )
    assert.strictEqual(
      normalizeViewerUrl('http://localhost:3000/view'),
      'http://localhost:3000/view'
    )
    assert.strictEqual(
      normalizeViewerUrl(`http://${ROOT}.localhost:4173/_fp/share`),
      `http://${ROOT}.localhost:4173/_fp/share`
    )
    assert.strictEqual(
      normalizeViewerUrl('http://127.0.0.1:8080/'),
      'http://127.0.0.1:8080/'
    )
    assert.strictEqual(
      normalizeViewerUrl('http://[::1]:8080/'),
      'http://[::1]:8080/'
    )
    assert.strictEqual(FILECOIN_VIEWER_URL, 'https://filecoin.page/')
    assert.strictEqual(isSafeViewerUrl(FILECOIN_VIEWER_URL), true)
    assert.strictEqual(isSafeViewerUrl('http://localhost:3000/'), true)
    assert.strictEqual(
      isSafeViewerUrl(`http://${ROOT}.localhost:4173/_fp/share`),
      true
    )
    assert.strictEqual(isSafeViewerUrl('http://.localhost:4173/'), false)
    assert.strictEqual(isSafeViewerUrl('http://localhost.example/'), false)
    assert.strictEqual(isSafeViewerUrl('http://viewer.example/'), false)
    assert.strictEqual(isLoopbackHost('localhost'), true)
    assert.strictEqual(isLoopbackHost(`${ROOT}.localhost`), true)
    assert.strictEqual(isLoopbackHost('example.com'), false)
    assert.strictEqual(isSafeViewerUrl('javascript:alert(1)'), false)
    assert.strictEqual(isSafeViewerUrl('not a url'), false)

    for (const bad of [
      'http://viewer.example/',
      'javascript:alert(1)',
      'not-a-url',
    ]) {
      expect(() => formatShareLink(bad, ROOT, new Uint8Array([0x83]))).toThrow(
        expect.toSatisfy(
          (error: unknown) =>
            error instanceof ShareLinkError && error.code === 'bad-viewer-url'
        )
      )
    }
    const spaced = formatShareLink(
      'https://viewer.test/my app',
      ROOT,
      new Uint8Array([0x83])
    )
    assert.ok(spaced.startsWith(`https://viewer.test/my%20app#v1/${ROOT}&d=`))
  })

  test('looksLikeShareLink detects URLs, fragments, and pasted credentials without matching CIDs', () => {
    assert.strictEqual(looksLikeShareLink(`${VIEWER}#v1/${ROOT}&d=gw`), true)
    assert.strictEqual(looksLikeShareLink('https://viewer.test/v1/abc'), true)
    assert.strictEqual(looksLikeShareLink('fak1_abc'), true)
    assert.strictEqual(looksLikeShareLink('fgr1_abc'), true)
    assert.strictEqual(looksLikeShareLink(`v1/${ROOT}&d=gw`), true)
    assert.strictEqual(looksLikeShareLink(ROOT.toString()), false)
    assert.strictEqual(looksLikeShareLink('res_abc123'), false)
  })
})
