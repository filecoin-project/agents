import { deriveGroupKey, KeysmithError } from '@filoz/keysmith'
import * as fee from 'filecoin-encryption-envelope'
import { assert, describe, expect, test } from 'vitest'
import { emitInnerCar, planInnerCar, unpackInnerCar } from '../src/car/index.ts'
import {
  CAR_CONTENT_TYPE,
  CHUNK_SIZE,
  type Credentials,
  credentialKeyResolver,
  decrypt,
  decryptToSink,
  encrypt,
  encryptPlan,
  grantKeyResolver,
  isEnvelope,
  ownerKeyResolver,
  readAuthenticatedHeader,
  readEnvelopeHeader,
  toDecryptError,
  wrapOverhead,
} from '../src/envelope.ts'
import { DecryptError, EncryptionError, errorCode } from '../src/errors.ts'
import { checkGroup } from '../src/group-key.ts'
import { grantForWrite, openSessionGrants } from '../src/keys.ts'
import {
  CALIBRATION_CHAIN_ID,
  FAR_FUTURE,
  GROUP_KEY,
  makeGrant,
  OTHER_SESSION_KEY,
  OWNER,
  SESSION_KEY,
  STRANGER,
} from './fixtures/keys.ts'
import {
  collect,
  hasBytes,
  LIVE,
  memoryInput,
  memorySink,
  randomBytes,
  sameBytes,
  seal as sealTree,
  streamOf,
} from './helpers.ts'

/** A plaintext name that must never reach an error message. */
const SECRET = 'payroll-2026-secret'
const TREE = {
  [SECRET]: null,
  [`${SECRET}/a.txt`]: 'alpha',
  [`${SECRET}/big.bin`]: new Uint8Array(randomBytes(CHUNK_SIZE * 2 + 1234)),
  [`${SECRET}/empty`]: null,
}

const owner: Credentials = { owner: OWNER }
const session = async (
  group?: string,
  sessionKey = SESSION_KEY
): Promise<Credentials> => ({
  session: {
    sessionKey,
    walletAddress: OWNER.address,
    chainId: CALIBRATION_CHAIN_ID,
    groupKeyId: GROUP_KEY,
    grants: [await makeGrant({ ...(group != null && { group }) })],
  },
})

/** Pack and encrypt `TREE` with `credentials`; returns the envelope bytes and the labels. */
const seal = (credentials: Credentials, group?: string) =>
  sealTree(TREE, credentials, group)

/** Decrypt and unpack, returning the sink, or the error. */
async function open(bytes: Uint8Array, credentials: Credentials | undefined) {
  const sink = memorySink()
  const result = await decryptToSink(
    streamOf(bytes),
    credentialKeyResolver(credentials),
    sink
  )
  return { sink, result }
}

/** Assert a decryption fails with `code`, and that its message names nothing from inside. */
async function fails(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => {
    assert.ok(error instanceof DecryptError, String(error))
    assert.strictEqual(error.code, code)
    assert.ok(!error.message.includes(SECRET), error.message)
    assert.ok(!/baf[a-z0-9]{20,}/.test(error.message), error.message)
    return true
  })
}

describe('encrypt and decrypt', () => {
  test('round-trips a folder with the owner wallet', async () => {
    const { bytes, labels, dataSetMetadata } = await seal(owner)
    const { commitment } = await deriveGroupKey(OWNER, {
      owner: OWNER.address,
      groupKeyId: GROUP_KEY,
    })

    assert.strictEqual(labels['foc/gkid'], GROUP_KEY)
    assert.strictEqual(labels['foc/own'], OWNER.address.toLowerCase())
    assert.deepEqual(dataSetMetadata, {
      'foc/enc': '1',
      'foc/gkid': GROUP_KEY,
      'foc/kc': commitment,
    })
    const { sink, result } = await open(bytes, owner)
    assert.strictEqual(result.name, SECRET)
    assert.deepEqual(
      sink.files.get(`${SECRET}/big.bin`),
      TREE[`${SECRET}/big.bin`]
    )
    assert.deepEqual(sink.dirs, [SECRET, `${SECRET}/empty`])
  })

  test('writes the header filecoin-pin reads: content type, chunk size, length, labels', async () => {
    const { bytes, labels, plan } = await seal(owner)
    const header = await readEnvelopeHeader(bytes)

    assert.deepEqual({ ...header?.labels }, labels)
    assert.strictEqual(header?.plaintextLength, plan.contentLength)
    assert.strictEqual(await isEnvelope(bytes), true)
    assert.ok(
      bytes.length - plan.contentLength <= wrapOverhead(plan.contentLength)
    )
    assert.ok(
      !hasBytes(bytes, new TextEncoder().encode(SECRET)),
      'the name is inside the ciphertext'
    )
    assert.strictEqual(CAR_CONTENT_TYPE, 'application/vnd.ipld.car')
  })

  test("budgets the group's bytes in the header", async () => {
    // Max-length valid group path (128 ASCII bytes: 32 + 1 + 32 + 1 + 32 + 1 + 29).
    const group = [
      'a'.repeat(32),
      'b'.repeat(32),
      'c'.repeat(32),
      'd'.repeat(29),
    ].join('/')
    assert.strictEqual(group.length, 128)
    const { bytes, plan } = await seal(owner, group)
    const added = bytes.length - plan.contentLength
    assert.strictEqual(
      wrapOverhead(plan.contentLength, group),
      wrapOverhead(plan.contentLength) + group.length
    )
    assert.ok(added <= wrapOverhead(plan.contentLength, group))
  })

  test('derives a fresh piece key per object: the same input encrypts differently', async () => {
    const first = await seal(owner)
    const second = await seal(owner)
    assert.notStrictEqual(first.labels['foc/salt'], second.labels['foc/salt'])
    assert.ok(!sameBytes(first.bytes, second.bytes))
  })

  test('round-trips with a session key Grant, under a group, and the owner opens it too', async () => {
    const credentials = await session('team')
    const { bytes, labels } = await seal(credentials, 'team/a')
    assert.strictEqual(labels['foc/group'], 'team/a')
    assert.strictEqual((await open(bytes, credentials)).result.files, 2)
    assert.strictEqual((await open(bytes, owner)).result.files, 2)
  })

  test('a session key writes only where a Grant reaches, and checks the chain agrees', async () => {
    const credentials = await session('team')
    await expect(seal(credentials, 'other')).rejects.toMatchObject({
      code: 'no-grant-for-group',
    })
    const disagreeing = [
      {
        dataSetId: 3n,
        metadata: { 'foc/enc': '1', 'foc/gkid': GROUP_KEY, 'foc/kc': 'v2.00' },
      },
    ]
    const { input, source } = memoryInput(TREE)
    const plan = await planInnerCar(input, source)
    await expect(
      encryptPlan(plan, source, { credentials, dataSets: disagreeing })
    ).rejects.toMatchObject({ code: 'chain-disagrees' })
  })

  test('a bad group fails as bad-group before the owner wallet signs', async () => {
    let signatures = 0
    const counting: Credentials = {
      owner: {
        address: OWNER.address,
        signTypedData: (args: Parameters<typeof OWNER.signTypedData>[0]) => {
          signatures++
          return OWNER.signTypedData(args)
        },
      },
    }
    await expect(seal(counting, 'bad//group')).rejects.toMatchObject({
      code: 'bad-group',
    })
    assert.strictEqual(signatures, 0)
  })

  test('a cancelled signal stops signing, grant opening, and post-decrypt sink writes', async () => {
    const { bytes, labels } = await seal(owner)
    const held = await session()
    if (!('session' in held)) throw new Error('unreachable')
    let signatures = 0
    const counting = {
      address: OWNER.address,
      signTypedData: (args: Parameters<typeof OWNER.signTypedData>[0]) => {
        signatures++
        return OWNER.signTypedData(args)
      },
    }
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      decryptToSink(streamOf(bytes), ownerKeyResolver(counting), memorySink(), {
        signal: aborted.signal,
      })
    ).rejects.toMatchObject({ name: 'DecryptError', code: 'decrypt-failed' })
    assert.strictEqual(signatures, 0)

    const midSign = new AbortController()
    const slow = {
      address: OWNER.address,
      signTypedData: async (
        args: Parameters<typeof OWNER.signTypedData>[0]
      ) => {
        signatures++
        midSign.abort()
        return await OWNER.signTypedData(args)
      },
    }
    await expect(async () =>
      ownerKeyResolver(slow)({ appMetadata: labels } as never, midSign.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    assert.strictEqual(signatures, 1)

    const grantAbort = new AbortController()
    const reported: string[] = []
    const failing = grantKeyResolver({
      ...held.session,
      grants: ['fgr1_', ...held.session.grants],
      onIgnored: (error) => reported.push(error.code),
    })({ appMetadata: labels } as never, grantAbort.signal)
    grantAbort.abort()
    await expect(async () => failing).rejects.toMatchObject({
      name: 'AbortError',
    })
    assert.deepEqual(reported, [])

    const postDecrypt = new AbortController()
    const memory = memorySink()
    let writes = 0
    await expect(
      decryptToSink(
        streamOf(bytes),
        ownerKeyResolver(OWNER),
        {
          begin: (tree) => {
            memory.begin(tree)
            postDecrypt.abort()
          },
          write: (path, offset, chunk) => {
            writes++
            memory.write(path, offset, chunk)
          },
        },
        { signal: postDecrypt.signal }
      )
    ).rejects.toMatchObject({ name: 'DecryptError', code: 'decrypt-failed' })
    assert.strictEqual(writes, 0)
  })

  test('with the recorded commitment the owner wallet signs once, and a wrong one fails as commitment-mismatch', async () => {
    const { bytes, labels, dataSetMetadata } = await seal(owner)
    let signatures = 0
    const counting = {
      address: OWNER.address,
      signTypedData: (args: Parameters<typeof OWNER.signTypedData>[0]) => {
        signatures++
        return OWNER.signTypedData(args)
      },
    }
    const recorded = dataSetMetadata['foc/kc'] as string
    const asked: unknown[] = []
    const sink = memorySink()
    await decryptToSink(
      streamOf(bytes),
      ownerKeyResolver(counting, {
        commitment: (ref) => {
          asked.push(ref)
          return recorded
        },
      }),
      sink
    )
    assert.strictEqual(signatures, 1)
    assert.deepEqual(asked, [
      { owner: OWNER.address, groupKeyId: labels['foc/gkid'] },
    ])
    // Undefined falls back to two signatures.
    signatures = 0
    await ownerKeyResolver(counting, { commitment: () => undefined })({
      appMetadata: labels,
    } as never)
    assert.strictEqual(signatures, 2)
    // A commitment of another key: one signature, then the mismatch, with Keysmith's code as the cause.
    signatures = 0
    await expect(
      ownerKeyResolver(counting, {
        commitment: () => `v2.${'0'.repeat(32)}`,
      })({ appMetadata: labels } as never)
    ).rejects.toSatisfy((error: unknown) => {
      assert.ok(error instanceof DecryptError, String(error))
      assert.strictEqual(error.code, 'decrypt-failed')
      assert.strictEqual(
        (error.cause as { code?: string } | undefined)?.code,
        'commitment-mismatch'
      )
      return true
    })
    assert.strictEqual(signatures, 1)
  })

  test('a resolver can be called without a signal, as for a range read', async () => {
    const { labels } = await seal(owner)
    const held = await session()
    const info = { appMetadata: labels } as never
    // A one-argument call is the point: it must typecheck, as the README describes.
    const keys = [
      await ownerKeyResolver(OWNER)(info),
      await credentialKeyResolver(owner)(info),
      await credentialKeyResolver(held)(info),
    ]
    for (const key of keys) {
      assert.strictEqual(key.length, 32)
      key.fill(0)
    }
  })

  test('another wallet gets a message naming the owner and the group key', async () => {
    const { bytes } = await seal(owner)
    await fails(open(bytes, { owner: STRANGER }), 'not-owner')
    await expect(open(bytes, { owner: STRANGER })).rejects.toThrow(
      new RegExp(
        `belongs to ${OWNER.address.toLowerCase()} under group key ${GROUP_KEY}`
      )
    )
  })

  test('no credentials, or Grants for another group key, are refused', async () => {
    const { bytes } = await seal(owner)
    await fails(open(bytes, undefined), 'no-credentials')
    const other = await session()
    if ('session' in other)
      other.session.grants = [
        await makeGrant({ groupKey: `0x${'ab'.repeat(16)}` }),
      ]
    if ('session' in other) other.session.groupKeyId = `0x${'ab'.repeat(16)}`
    await fails(open(bytes, other), 'not-owner')
  })

  test('a Grant for another session key, or one outside the piece group, opens nothing', async () => {
    const { bytes } = await seal(owner)
    await fails(
      open(bytes, await session(undefined, OTHER_SESSION_KEY)),
      'wrong-session-key'
    )
    await fails(open(bytes, await session('elsewhere')), 'no-grant-for-group')
  })

  test('a flipped ciphertext byte fails as a wrong key or a modified file', async () => {
    const { bytes } = await seal(owner)
    const tampered = bytes.slice()
    tampered[tampered.length - 100] = (tampered[tampered.length - 100] ?? 0) ^ 1
    await fails(open(tampered, owner), 'wrong-key-or-modified')
  })

  test('a truncated envelope fails as incomplete, even by one byte', async () => {
    const { bytes } = await seal(owner)
    await fails(open(bytes.slice(0, bytes.length - 1), owner), 'truncated')
    await fails(
      open(bytes.slice(0, bytes.length - CHUNK_SIZE - 16), owner),
      'truncated'
    )
  })

  test('the plaintext of a failed decryption is never released as complete', async () => {
    const { bytes } = await seal(owner)
    const stream = decrypt(
      streamOf(bytes.slice(0, bytes.length - 1)),
      ownerKeyResolver(OWNER)
    )
    await expect(collect(stream)).rejects.toMatchObject({ code: 'truncated' })
  })

  test('a sink failure cancels the download, keeps its code, and carries it as the cause', async () => {
    const { bytes } = await seal(owner)
    let pulled = 0
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= bytes.length) return controller.close()
        controller.enqueue(bytes.slice(pulled, pulled + 16 * 1024))
        pulled += 16 * 1024
      },
      cancel() {
        cancelled = true
      },
    })
    const full = Object.assign(new Error(`no space for ${SECRET}`), {
      code: 'ENOSPC',
    })
    await fails(
      decryptToSink(source, ownerKeyResolver(OWNER), {
        begin: () => {
          throw full
        },
        write: () => undefined,
      }).catch((error: unknown) => {
        assert.strictEqual((error as Error).cause, full)
        assert.match((error as Error).message, /ENOSPC/)
        throw error
      }),
      'decrypt-failed'
    )
    assert.strictEqual(cancelled, true)
    assert.ok(pulled < bytes.length, `pulled ${pulled} of ${bytes.length}`)
  })

  test('plain content is not an envelope', async () => {
    assert.strictEqual(
      await isEnvelope(new TextEncoder().encode('hello')),
      false
    )
    assert.strictEqual(await readEnvelopeHeader(new Uint8Array(0)), undefined)
    await fails(open(new TextEncoder().encode('hello'), owner), 'not-encrypted')
  })

  test('encrypt refuses a stream of another length than it committed to', async () => {
    const { input, source } = memoryInput(TREE)
    const plan = await planInnerCar(input, source)
    const sealed = await encrypt(emitInnerCar(plan, source), {
      credentials: owner,
      dataSets: [],
      contentLength: plan.contentLength + 1,
    })
    await expect(collect(sealed.envelope)).rejects.toMatchObject({
      code: 'encrypt-failed',
    })
  })

  test("an owner-mode resolver reads an upload with no foc/own as the wallet's, as session mode does", async () => {
    const { labels } = await seal(owner)
    const { 'foc/own': _owner, ...unnamed } = labels
    const named = await ownerKeyResolver(OWNER)(
      { appMetadata: labels } as never,
      LIVE
    )
    const key = await ownerKeyResolver(OWNER)(
      { appMetadata: unnamed } as never,
      LIVE
    )
    assert.deepEqual(key, named)
    await expect(async () =>
      ownerKeyResolver(() => undefined)({ appMetadata: unnamed } as never, LIVE)
    ).rejects.toMatchObject({
      code: 'no-credentials',
      message: expect.stringMatching(/an unnamed owner/),
    })
  })

  test('zeroes the key once the last plaintext byte is read, without another read', async () => {
    const { bytes, plan } = await seal(owner)
    let key: Uint8Array = new Uint8Array(0)
    const reader = decrypt(streamOf(bytes), async (info, signal) => {
      const resolved = await ownerKeyResolver(OWNER)(info, signal)
      key = resolved
      return resolved
    }).getReader()
    let read = 0
    while (read < plan.contentLength) {
      const { done, value } = await reader.read()
      assert.ok(!done)
      read += value.length
    }
    assert.strictEqual(read, plan.contentLength)
    for (let i = 0; i < 200 && key.some((b) => b !== 0); i++)
      await new Promise((resolve) => setTimeout(resolve, 1))
    assert.ok(key.length > 0 && key.every((b) => b === 0))
  })

  test('surplus bytes after the envelope are wrong-key-or-modified, a cut one is truncated', async () => {
    const { bytes } = await seal(owner)
    const longer = new Uint8Array(bytes.length + 1)
    longer.set(bytes)
    await expect(
      collect(decrypt(streamOf(longer), ownerKeyResolver(OWNER)))
    ).rejects.toMatchObject({ code: 'wrong-key-or-modified' })
    await expect(
      collect(decrypt(streamOf(bytes.subarray(0, -1)), ownerKeyResolver(OWNER)))
    ).rejects.toMatchObject({ code: 'truncated' })
  })

  test('decryptToSink refuses a bad limit as a RangeError before it asks for a key', async () => {
    const { bytes } = await seal(owner)
    for (const options of [
      { maxMetadataBytes: -1 },
      { maxVisits: -1 },
      { maxEntries: Number.NaN },
      { maxTotalPathBytes: 1.5 },
    ]) {
      let asked = 0
      await expect(
        decryptToSink(
          streamOf(bytes),
          () => {
            asked++
            return Promise.reject(new Error('unreachable'))
          },
          memorySink(),
          options
        )
      ).rejects.toThrow(RangeError)
      assert.strictEqual(asked, 0)
    }
    let pulled = 0
    await expect(
      unpackInnerCar(
        (function* () {
          pulled++
          yield new Uint8Array(1)
        })(),
        memorySink(),
        { maxVisits: -1 }
      )
    ).rejects.toThrow(RangeError)
    assert.strictEqual(pulled, 0)
  })

  test("a sink's error is decrypt-failed even when its text reads like Keysmith's", async () => {
    const { bytes } = await seal(owner)
    const denied = Object.assign(
      new Error(
        'EACCES: /keysmith 0.1.0 (format 1) data is not supported: a grant with v 1'
      ),
      { code: 'EACCES' }
    )
    const sink = {
      ...memorySink(),
      write() {
        throw denied
      },
    }
    await expect(
      decryptToSink(streamOf(bytes), ownerKeyResolver(OWNER), sink)
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DecryptError &&
        error.code === 'decrypt-failed' &&
        error.cause === denied
    )
  })

  test('a resolver called directly fails with a code, not the wallet error', async () => {
    const { bytes } = await seal(owner)
    const info = await fee.parse(bytes)
    const refused = new Error(`User rejected: ${SECRET}`)
    const refusing = {
      address: OWNER.address,
      signTypedData: () => Promise.reject(refused),
    }
    await expect(async () =>
      ownerKeyResolver(refusing as never)(info as never, LIVE)
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DecryptError &&
        error.code === 'decrypt-failed' &&
        error.cause === refused &&
        !error.message.includes(SECRET)
    )
  })

  test('zeroes a key the resolver returns after the stream was cancelled', async () => {
    const { bytes } = await seal(owner)
    const key = new Uint8Array(randomBytes(32))
    let notifyAsked = (): void => undefined
    const asked = new Promise<void>((resolve) => {
      notifyAsked = resolve
    })
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const reader = decrypt(streamOf(bytes), async () => {
      notifyAsked()
      await gate
      return key
    }).getReader()
    const pending = reader.read().catch(() => undefined)
    await asked
    await reader.cancel()
    release()
    await pending
    // Let the resumed resolver microtask finish zeroing the key.
    await Promise.resolve()
    assert.ok(key.every((b) => b === 0))
  })

  test("encrypt turns a wallet's or Keysmith's error into encrypt-failed with its cause", async () => {
    const { input, source } = memoryInput(TREE)
    const plan = await planInnerCar(input, source)
    const refused = new Error('User rejected the request')
    const wallet = {
      address: OWNER.address,
      signTypedData: () => Promise.reject(refused),
    }
    await expect(
      encryptPlan(plan, source, {
        credentials: { owner: wallet as never },
        dataSets: [],
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof EncryptionError &&
        error.code === 'encrypt-failed' &&
        error.cause === refused
    )
    // A well-formed foc/kc that the owner's key doesn't match: Keysmith refuses after signing.
    const dataSets = [
      {
        dataSetId: 1n,
        metadata: {
          'foc/enc': '1',
          'foc/gkid': GROUP_KEY,
          'foc/kc': `v2.${'00'.repeat(16)}`,
        },
      },
    ]
    await expect(
      encryptPlan(plan, source, { credentials: owner, dataSets })
    ).rejects.toMatchObject({ name: 'EncryptionError', code: 'encrypt-failed' })
  })

  test("keeps the code of this package's own errors, and a WebCrypto failure is decrypt-failed", async () => {
    const { bytes } = await seal(owner)
    const own = new EncryptionError('bad-group', 'Invalid group')
    await expect(
      collect(decrypt(streamOf(bytes), () => Promise.reject(own)))
    ).rejects.toMatchObject({
      name: 'DecryptError',
      code: 'bad-group',
      message: 'Invalid group',
    })
    const crypto = new fee.errors.CryptoOperationError('decrypt failed')
    assert.strictEqual(toDecryptError(crypto).code, 'decrypt-failed')
    assert.strictEqual(toDecryptError(crypto).cause, crypto)
  })

  test('a cut envelope that declares no length is truncated, and only excess bytes are longer than the header', () => {
    // FEE's base class, as its chunk layout throws for a final chunk too short to hold a tag when no plaintext_length is declared.
    const layout = new fee.errors.InvalidCiphertextLengthError('layout')
    assert.strictEqual(toDecryptError(layout).code, 'truncated')
    assert.strictEqual(
      toDecryptError(new fee.errors.TruncatedCiphertextError('cut')).code,
      'truncated'
    )
    const excess = toDecryptError(new fee.errors.ExcessCiphertextError('more'))
    assert.strictEqual(excess.code, 'wrong-key-or-modified')
    assert.match(excess.message, /longer than its header declares/)
  })

  test('an error code copied into a message is only a code: a path or anything else gives the class name', () => {
    assert.strictEqual(
      errorCode(Object.assign(new Error('x'), { code: 'ENOSPC' })),
      'ENOSPC'
    )
    assert.strictEqual(
      errorCode(Object.assign(new Error('x'), { code: 'ERR_INVALID_STATE' })),
      'ERR_INVALID_STATE'
    )
    assert.strictEqual(
      errorCode(Object.assign(new TypeError('x'), { code: '/private/secret' })),
      'TypeError'
    )
    assert.strictEqual(
      errorCode({ code: 'has space', name: 'a/b' }),
      'unknown error'
    )
    for (const code of ['ABORT_ERR', 'EACCES', 'ERR_STREAM_PREMATURE_CLOSE'])
      assert.strictEqual(errorCode({ code }), code)
    for (const code of ['payroll', 'PAYROLL', 'not-unixfs'])
      assert.strictEqual(errorCode({ code }), 'unknown error')
    for (const name of ['AbortError', 'Error', 'InvalidAddressError'])
      assert.strictEqual(errorCode({ name }), name)
    // A Keysmith error names its code, never its message or refused value.
    assert.strictEqual(
      errorCode(
        new KeysmithError('commitment-mismatch', SECRET, { value: SECRET })
      ),
      'KeysmithError (commitment-mismatch)'
    )
    assert.strictEqual(
      errorCode(new KeysmithError('/private/secret' as never, 'x')),
      'KeysmithError'
    )
    // An Access key, or another secret that fits a word's alphabet, is not a code.
    const key = `fak1_${'A'.repeat(43)}`
    for (const value of [key, key.toUpperCase(), 'fak1_AQID', 'A'.repeat(64)])
      assert.strictEqual(
        errorCode({ code: value, name: value }),
        'unknown error'
      )
  })

  test('format-1 and bad-group messages repeat nothing a resolver or caller wrote', () => {
    const wrapped = new fee.errors.KeyResolutionError('resolver failed', {
      cause: new KeysmithError(
        'format-1',
        `keysmith 0.1.0 (format 1) data is not supported: ${SECRET}`
      ),
    })
    const error = toDecryptError(wrapped)
    assert.strictEqual(error.code, 'format-1')
    assert.ok(!error.message.includes(SECRET), error.message)
    assert.match(error.message, /format 1/)
    const subject = toDecryptError(
      new fee.errors.KeyResolutionError('resolver failed', {
        cause: new KeysmithError(
          'format-1',
          'keysmith 0.1.0 (format 1) data is not supported: a payroll with v 1'
        ),
      })
    )
    assert.ok(!subject.message.includes('payroll'), subject.message)
    for (const bad of [
      ` ${SECRET}`,
      'Team/a',
      'caf\u00e9',
      '.hidden',
      'a'.repeat(33),
      'a/b/c/d/e/f/g/h/i',
      ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(30)].join(
        '/'
      ),
    ]) {
      expect(() => checkGroup(bad)).toThrow(
        expect.toSatisfy(
          (thrown: unknown) =>
            thrown instanceof EncryptionError &&
            thrown.code === 'bad-group' &&
            !thrown.message.includes(SECRET)
        )
      )
    }
  })

  test('decrypt and decryptToSink refuse a locked stream as a DecryptError', async () => {
    const { bytes } = await seal(owner)
    const locked = streamOf(bytes)
    locked.getReader()
    expect(() => decrypt(locked, ownerKeyResolver(OWNER))).toThrow(
      expect.objectContaining({
        name: 'DecryptError',
        code: 'decrypt-failed',
      })
    )
    await expect(
      decryptToSink(locked, ownerKeyResolver(OWNER), memorySink())
    ).rejects.toMatchObject({ name: 'DecryptError', code: 'decrypt-failed' })
  })

  test('reads an envelope passed as one Uint8Array', async () => {
    const { bytes, plan } = await seal(owner)
    const plaintext = await collect(decrypt(bytes, ownerKeyResolver(OWNER)))
    assert.strictEqual(plaintext.length, plan.contentLength)
  })
})

describe('Grant selection', () => {
  const sessionWith = (
    grants: string[],
    extra: { chainId?: number; now?: number } = {}
  ): Credentials => ({
    session: {
      sessionKey: SESSION_KEY,
      walletAddress: OWNER.address,
      groupKeyId: GROUP_KEY,
      grants,
      ...extra,
    },
  })

  test('with no chain id, considers the Grants of every network, in any order', async () => {
    const red = await makeGrant({ group: 'red', chainId: 314 })
    const blue = await makeGrant({ group: 'blue' })
    const { bytes } = await seal(
      sessionWith([blue], { chainId: CALIBRATION_CHAIN_ID }),
      'blue'
    )
    for (const grants of [
      [red, blue],
      [blue, red],
    ]) {
      const { sink } = await open(bytes, sessionWith(grants))
      assert.strictEqual(sink.files.get(`${SECRET}/a.txt`)?.length, 5)
    }
  })

  test('picks Grants at the session time, not the clock', async () => {
    const past = Math.floor(Date.now() / 1000) - 7200
    const old = await makeGrant({
      group: 'team',
      expires: past + 3600,
      now: past,
    })
    const then = sessionWith([old], {
      chainId: CALIBRATION_CHAIN_ID,
      now: past + 60,
    })
    const { bytes } = await seal(then, 'team')
    const { sink } = await open(bytes, then)
    assert.strictEqual(sink.files.get(`${SECRET}/a.txt`)?.length, 5)
  })

  test('writes with the later of two Grants for one group, not as an ambiguous group', async () => {
    const credentials = sessionWith(
      [
        await makeGrant({ group: 'team', expires: FAR_FUTURE - 1000 }),
        await makeGrant({ group: 'team' }),
      ],
      { chainId: CALIBRATION_CHAIN_ID }
    )
    if (!('session' in credentials)) throw new Error('unreachable')
    const grants = await openSessionGrants(credentials.session)
    assert.strictEqual(grantForWrite(grants, undefined).expires, FAR_FUTURE)
    for (const g of grants) g.key.fill(0)
  })

  test.each([
    { caller: 'openSessionGrants', ignored: 1, throws: false },
    { caller: 'openSessionGrants', ignored: 2, throws: false },
    { caller: 'openSessionGrants', ignored: 1, throws: true },
    { caller: 'grantKeyResolver', ignored: 2, throws: false },
  ])(
    '$caller honors an abort in onIgnored (ignored=$ignored, throws=$throws)',
    async ({ caller, ignored, throws }) => {
      const refused = ['fgr1_', 'garbage'].slice(0, ignored)
      const credentials = sessionWith([...refused, await makeGrant({})])
      if (!('session' in credentials)) throw new Error('unreachable')
      const controller = new AbortController()
      const reason = new Error('cancelled while reporting a Grant')
      let reports = 0
      const held = {
        ...credentials.session,
        onIgnored: () => {
          reports++
          controller.abort(reason)
          if (throws) throw new Error('listener failed after aborting')
        },
      }
      if (caller === 'openSessionGrants') {
        await expect(openSessionGrants(held, controller.signal)).rejects.toBe(
          reason
        )
      } else {
        const { bytes } = await seal(owner)
        const info = await fee.parse(bytes)
        await expect(
          grantKeyResolver(held)(info, controller.signal)
        ).rejects.toBe(reason)
      }
      assert.strictEqual(reports, 1)
    }
  )

  test('an onIgnored that throws still fails the open, with the error it threw', async () => {
    const past = Math.floor(Date.now() / 1000) - 7200
    const boom = new Error('listener failed')
    const credentials = sessionWith(
      [
        await makeGrant({ expires: past + 3600, now: past }),
        await makeGrant({}),
      ],
      { chainId: CALIBRATION_CHAIN_ID }
    )
    if (!('session' in credentials)) throw new Error('unreachable')
    await expect(
      openSessionGrants({
        ...credentials.session,
        onIgnored: () => {
          throw boom
        },
      })
    ).rejects.toSatisfy((error: unknown) => error === boom)
  })
})

describe('envelope detection', () => {
  test('a one-shot FEE envelope around a CAR is an envelope, as in filecoin-pin, and decrypting it says why it fails', async () => {
    const bytes = await fee.aesGcm.encrypt(new Uint8Array(5), {
      cek: new Uint8Array(randomBytes(32)),
      contentType: CAR_CONTENT_TYPE,
    })
    assert.strictEqual(await isEnvelope(bytes), true)
    assert.strictEqual(await readEnvelopeHeader(bytes), undefined)
    await fails(open(bytes, owner), 'not-encrypted')
  })
})

describe('readAuthenticatedHeader', () => {
  test('authenticates chunk 0, cancels a multi-chunk stream early, and zeroes the key', async () => {
    const big = memoryInput({
      'big.bin': randomBytes(CHUNK_SIZE * 8 + 50),
    })
    const plan = await planInnerCar(big.input, big.source)
    const encrypted = await encryptPlan(plan, big.source, {
      credentials: owner,
      dataSets: [],
      group: 'team/docs',
    })
    const full = await collect(encrypted.envelope)
    const unauthenticated = await readEnvelopeHeader(full)
    assert.ok(unauthenticated)

    let pulled = 0
    let cancelled = false
    let offset = 0
    const step = 64 * 1024
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (offset >= full.length) {
            controller.close()
            return
          }
          const chunk = full.subarray(offset, offset + step)
          offset += chunk.length
          pulled += chunk.length
          controller.enqueue(chunk)
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 }
    )

    let handedKey: Uint8Array | undefined
    const baseResolver = credentialKeyResolver(owner)
    const header = await readAuthenticatedHeader(
      stream,
      async (info, signal) => {
        const key = await baseResolver(info, signal)
        handedKey = key
        return key
      }
    )
    assert.deepEqual(header.labels, unauthenticated.labels)
    assert.strictEqual(header.view.group, 'team/docs')
    assert.strictEqual(header.headerLength, unauthenticated.headerLength)
    assert.strictEqual(header.plaintextLength, unauthenticated.plaintextLength)
    assert.strictEqual(cancelled, true)
    assert.ok(
      pulled < full.length,
      `expected early stop, pulled ${pulled}/${full.length}`
    )
    assert.ok(handedKey?.every((b) => b === 0))
  })

  test('rejects tampered chunk 0, wrong owner, and plain bytes', async () => {
    const { bytes } = await seal(owner)
    const header = await readEnvelopeHeader(bytes)
    assert.ok(header)

    const tampered = bytes.slice()
    const pos = header.headerLength + 10
    tampered[pos] = (tampered[pos] ?? 0) ^ 1
    await fails(
      readAuthenticatedHeader(tampered, credentialKeyResolver(owner)),
      'wrong-key-or-modified'
    )
    await fails(
      readAuthenticatedHeader(
        bytes,
        credentialKeyResolver({ owner: STRANGER })
      ),
      'not-owner'
    )
    await fails(
      readAuthenticatedHeader(
        new TextEncoder().encode('plain text'),
        credentialKeyResolver(owner)
      ),
      'not-encrypted'
    )
  })

  test('round-trips a multi-chunk envelope concurrently, interoperates with FEE, and rejects mid-stream tampering', async () => {
    // 10 FEE chunks (> CRYPTO_CONCURRENCY=8) so concurrent prefetch windows wrap.
    const big = new Uint8Array(randomBytes(CHUNK_SIZE * 10 + 777))
    const { bytes } = await sealTree({ 'big.bin': big }, owner)

    // Must decrypt identically via upstream `fee.decrypt` directly.
    const feePlain = await collect(
      streamOf(bytes).pipeThrough(fee.decrypt(ownerKeyResolver(OWNER)))
    )
    const ourPlain = await collect(
      decrypt(streamOf(bytes), ownerKeyResolver(OWNER))
    )
    assert.ok(sameBytes(ourPlain, feePlain))

    // Full decryptToSink round-trip.
    const { sink } = await open(bytes, owner)
    assert.ok(sameBytes(sink.files.get('big.bin') as Uint8Array, big))

    // Tamper with a byte deep inside chunk 6 (well past chunk 0).
    const tampered = bytes.slice()
    const offset = CHUNK_SIZE * 6 + 1234
    tampered[offset] = (tampered[offset] ?? 0) ^ 0x80
    await fails(open(tampered, owner), 'wrong-key-or-modified')
  })
})
