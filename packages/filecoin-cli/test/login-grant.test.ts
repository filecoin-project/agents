/**
 * Runs `filecoin login --encrypt`, `--group`, and `FILECOIN_GRANT` in process
 * against the fake session-key registry, with Grants issued as the Filecoin Pay
 * console issues them. Also covers runtime `FILECOIN_GRANT` overrides.
 */
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { afterEach, describe, test } from 'node:test'
import {
  issueGrant,
  keyAgreementParams,
} from '@filecoin-project/encryption/grant'
import { isCliError } from 'clipact'
import { assertContract, invoke } from 'clipact/testing'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { createApp } from '../src/app.ts'
import {
  covers,
  describeGrants,
  encryptCommand,
  holdsGrant,
  resolveGrants,
  widestNode,
} from '../src/auth/grants.ts'
import { prompts } from '../src/auth/prompt.ts'
import { DEFAULT_SCOPES } from '../src/auth/scopes.ts'
import { cli } from '../src/cli.ts'
import { status } from '../src/commands/status.ts'
import type { StoredSession } from '../src/config.ts'
import { openConfig, tempDir } from './helpers.ts'
import { approve, hooks, OWNER, OWNER_KEY, useRegistry } from './registry.ts'

const env = useRegistry()

/** Calibration's chain id. */
const CALIBRATION = 314159
/** Mainnet's chain id. */
const MAINNET = 314
const GROUP_KEY: Hex = '0x02ca08cf7e0222c8432adc159232b7eb'
const OTHER_GROUP_KEY: Hex = '0x00112233445566778899aabbccddeeff'
const STRANGER_KEY: Hex =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const NOW = Math.floor(Date.now() / 1000)

/**
 * A Grant made by filecoin-pin 2.4 (Keysmith 0.1.0, format 1), from the
 * encryption package's fixtures.
 */
const V1_GRANT =
  'fgr1_gwGBqwABAWhrZXlzcGFjZQJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUALKCM9-AiLIQyrcFZIyt-sEVDxEzd22qQD6K1hd0pngPRL6QpO8BQAGGgAEyy8HUGoMg9KNYHqOiNxnkftJ1-IIWEGdCbSL16RMCZ2Hjsznju8VSTRpq-2RHLu7I-Bporb53VomKJ-goC0IRqON69e6bUOcH7QUKmWcKFlpQI2nT5JjGwpQagyD0o1geo6I3GeR-0nX4gsa9IZXAFi6pwABAWhrZXlzcGFjZQJU85_W5RqtiPb0zmq4gnJ5z_-5ImYDUALKCM9-AiLIQyrcFZIyt-sEWEEEQ9-xkEnBkX7FqCJHDgkGNVOlDBknDtAvJ__SuOQjpQlgLGfm1EvV4j3YxrjJg33xI92pA85BM-J4cgycL0Yl1QVMYIy-eUdXcvuV3NhHBlgwikJobsjiFOwzSVnbA7-WyI7_-0AIn8UgnzuANx3YCl_SQDZrM8iUMIDuNL620d39'

/** What {@link makeGrant} varies. */
type GrantInput = {
  sessionKey: Hex
  ownerKey?: Hex
  groupKey?: Hex
  chainId?: number
  group?: string
  expires?: number
}

/** A Grant for `sessionKey`, issued as the console issues it. */
async function makeGrant(input: GrantInput): Promise<string> {
  const expires = input.expires ?? NOW + 30 * 86_400
  return issueGrant({
    owner: privateKeyToAccount(input.ownerKey ?? OWNER_KEY),
    groupKeyId: input.groupKey ?? GROUP_KEY,
    chainId: input.chainId ?? CALIBRATION,
    bearer: privateKeyToAccount(input.sessionKey).address,
    ...(await keyAgreementParams(input.sessionKey)),
    group: input.group,
    expires,
    // Keysmith refuses to sign an expired root, so sign it before it expires.
    now: Math.min(NOW, expires - 3600),
  })
}

/** The config file every run reads. */
function config() {
  return openConfig(env.FILECOIN_CONFIG_DIR as string)
}

/** The saved calibration session. */
function saved(): StoredSession {
  const session = config().get('sessions.calibration')
  assert.ok(session, 'no saved session')
  return session
}

/** The run's JSON result. */
type Result = {
  data?: Record<string, unknown> & {
    encryption?: {
      groupKeyId: string
      grants: { group?: string; expiresAt: string }[]
    }
  }
  error?: { code: string; message: string; details?: Record<string, unknown> }
  next?: { by: string; command?: string; description?: string }[]
}

/** Runs `filecoin login` with `args` and optional extra environment variables. */
async function login(
  args: string[] = [],
  extraEnv: Record<string, string> = {}
): Promise<Result> {
  const result = await invoke(cli, ['login', ...args], {
    env: { ...env, ...extraEnv },
  })
  return assertContract(result) as Result
}

/** Runs `filecoin login` with `FILECOIN_GRANT` set to `grant`. */
function loginGrant(grant: string, args: string[] = []): Promise<Result> {
  return login(args, { FILECOIN_GRANT: grant })
}

/** The steps of a result, as `[by, command]` pairs. */
const steps = (result: Result) =>
  result.next?.map((step) => [step.by, step.command])

const IMPORT = 'filecoin login --network calibration'

/** Start a login that asks for a Grant, approve it, and return its key. */
async function approvedAsking(args = ['--encrypt']): Promise<StoredSession> {
  const first = await login(args)
  assert.equal(first.error?.code, 'login_pending')
  const key = saved()
  approve(key.address, DEFAULT_SCOPES)
  return key
}

afterEach(() => {
  prompts.grant = original
})
const original = prompts.grant

describe('login --encrypt', () => {
  test('asks the console for a group key Grant with the setup link', async () => {
    const result = await login(['--encrypt'])
    assert.equal(result.error?.code, 'login_pending')
    assert.match(result.error?.message ?? '', /approval and a group key Grant/)
    const key = saved()
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.pathname, '/console/setup')
    assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
    assert.equal(url.searchParams.get('node'), 'groupKey')
    assert.equal(url.searchParams.get('maxdepth'), '0')
    const { pubkey, pubkeysig } = await keyAgreementParams(
      key.privateKey as Hex
    )
    assert.equal(url.searchParams.get('pubkey'), pubkey)
    assert.equal(url.searchParams.get('pubkeysig'), pubkeysig)
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.match(result.next?.[1]?.description ?? '', /FILECOIN_GRANT/)
    assert.equal(key.grantRequest?.node, 'groupKey')
  })

  test('--group asks for one group and implies --encrypt', async () => {
    const result = await login(['--group', 'photos/2026'])
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('node'), 'group:photos/2026')
    assert.equal(saved().grantRequest?.node, 'group:photos/2026')
  })

  test('refuses a group path with an empty or padded name', async () => {
    for (const group of ['a//b', '/a', 'a/ b']) {
      const result = await login(['--group', group])
      assert.equal(result.error?.code, 'invalid_input', group)
    }
  })

  test('needs addPieces in --scopes', async () => {
    const result = await login(['--encrypt', '--scopes', 'createDataSet'])
    assert.equal(result.error?.code, 'invalid_input')
    assert.match(result.error?.message ?? '', /addPieces/)
  })

  test('refuses --check with --encrypt, --group, or FILECOIN_GRANT', async () => {
    for (const args of [['--encrypt'], ['--group', 'a']]) {
      const result = await login(['--check', ...args])
      assert.equal(result.error?.code, 'invalid_input', args.join(' '))
    }
    const withGrant = await loginGrant('x', ['--check'])
    assert.equal(withGrant.error?.code, 'invalid_input')
    assert.match(withGrant.error?.message ?? '', /FILECOIN_GRANT/)
  })

  test('a bare login while pending keeps asking for the Grant', async () => {
    await login(['--group', 'a'])
    const key = saved()
    const again = await login()
    assert.equal(again.error?.code, 'login_pending')
    const url = new URL(String(again.error?.details?.url))
    assert.equal(url.searchParams.get('node'), 'group:a')
    assert.equal(saved().address, key.address)
  })

  test('--fresh asks for the same Grant with the new key', async () => {
    await login(['--group', 'a'])
    const key = saved()
    const fresh = await login(['--fresh'])
    assert.equal(fresh.error?.code, 'login_pending')
    const url = new URL(String(fresh.error?.details?.url))
    assert.notEqual(saved().address, key.address)
    assert.equal(url.searchParams.get('node'), 'group:a')
    assert.notEqual(url.searchParams.get('pubkey'), key.grantRequest?.pubkey)
  })

  test('an approved key asks for a Grant without --fresh', async () => {
    await login()
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    assert.equal((await login()).data?.address, key.address)

    const result = await login(['--encrypt'])
    assert.equal(result.error?.code, 'login_pending')
    assert.match(result.error?.message ?? '', /waiting for a group key Grant/)
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
    assert.equal(url.searchParams.get('node'), 'groupKey')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.equal(saved().address, key.address)
    assert.equal(saved().rootAddress, OWNER)
  })

  test('a human pastes the Grant at a prompt once the owner approves', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    let asked = 0
    prompts.grant = () => {
      asked += 1
      return Promise.resolve(`  ${grant}\n`)
    }
    // The owner already approved, so the wait ends at the first check.
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(asked, 1)
    assert.equal(result.data?.encryption?.groupKeyId, GROUP_KEY)
    assert.equal(saved().grants?.[0]?.text, grant)
    assert.equal(saved().grantRequest, undefined)
  })
})

describe('login with FILECOIN_GRANT', () => {
  test('imports the Grant, confirms the key, and saves no key it opens', async () => {
    const key = await approvedAsking()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await loginGrant(grant)
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(result.data?.address, key.address)
    assert.equal(result.data?.rootAddress, OWNER)
    assert.deepEqual(result.data?.encryption, {
      groupKeyId: GROUP_KEY,
      grants: [{ expiresAt: saved().grants?.[0]?.expiresAt }],
    })
    const session = saved()
    assert.equal(session.rootAddress, OWNER)
    assert.equal(session.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      session.grants?.map((g) => [g.text, g.node]),
      [[grant, 'groupKey']]
    )
    assert.equal(session.grantRequest, undefined, 'the request is answered')
    // A login that asks again finds the Grant and asks the console for nothing.
    const again = await login(['--group', 'photos'])
    assert.equal(again.error, undefined, String(again.error?.message))
  })

  test('waits for the approval when the owner has not approved yet', async () => {
    await login(['--encrypt'])
    const key = saved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'login_pending')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.match(result.next?.[1]?.description ?? '', /FILECOIN_GRANT/)
    assert.equal(saved().grants, undefined)
  })

  test('adds a second group Grant to the same key', async () => {
    const key = await approvedAsking(['--group', 'a'])
    const sessionKey = key.privateKey as Hex
    await loginGrant(await makeGrant({ sessionKey, group: 'a' }))

    const more = await login(['--group', 'b'])
    assert.equal(more.error?.code, 'login_pending')
    assert.equal(saved().grantRequest?.node, 'group:b')
    const result = await loginGrant(await makeGrant({ sessionKey, group: 'b' }))
    assert.deepEqual(
      result.data?.encryption?.grants.map((g) => g.group),
      ['a', 'b']
    )
    assert.equal(saved().address, key.address)
    assert.equal(saved().grantRequest, undefined)

    // A new Grant of a group replaces the saved one.
    await loginGrant(await makeGrant({ sessionKey, group: 'a' }))
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['group:b', 'group:a']
    )
  })

  /** Assert that `FILECOIN_GRANT` refuses `grant` as `reason`. */
  async function refuses(grant: string, reason: string): Promise<Result> {
    const result = await loginGrant(grant)
    assert.equal(
      result.error?.code,
      'grant_refused',
      String(result.error?.message)
    )
    assert.equal(result.error?.details?.reason, reason)
    return result
  }

  test('refuses a Grant from another owner, network, or session key', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await refuses(
      await makeGrant({ sessionKey, ownerKey: STRANGER_KEY }),
      'wrong-owner'
    )
    await refuses(
      await makeGrant({ sessionKey, chainId: MAINNET }),
      'wrong-network'
    )
    const other = await refuses(
      await makeGrant({ sessionKey: generatePrivateKey() }),
      'wrong-session-key'
    )
    assert.deepEqual(steps(other), [
      ['agent', 'filecoin login --network calibration --encrypt'],
    ])
    assert.equal(saved().grants, undefined)
  })

  test('refuses an expired Grant, a format 1 Grant, and a cut paste', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await refuses(await makeGrant({ sessionKey, expires: NOW - 60 }), 'expired')
    await refuses(V1_GRANT, 'format-1')
    const grant = await makeGrant({ sessionKey })
    const cut = await refuses(grant.slice(0, 120), 'incomplete')
    assert.deepEqual(steps(cut), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.match(cut.next?.[1]?.description ?? '', /FILECOIN_GRANT/)
    await refuses('fak1_c2VjcmV0', 'access-key-pasted')
  })

  test('refuses a Grant of another group key than the saved ones', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await loginGrant(await makeGrant({ sessionKey }))
    await refuses(
      await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY, group: 'x' }),
      'wrong-group-key'
    )
  })

  test('needs a saved key and takes no request flags', async () => {
    const grant = await makeGrant({ sessionKey: generatePrivateKey() })
    const none = await loginGrant(grant)
    assert.equal(none.error?.code, 'auth_required')
    assert.deepEqual(steps(none), [
      ['agent', 'filecoin login --network calibration --encrypt'],
    ])
    for (const args of [
      ['--fresh'],
      ['--encrypt'],
      ['--group', 'a'],
      ['--scopes', 'addPieces'],
      ['--name', 'laptop'],
      ['--days', '7'],
    ]) {
      const result = await loginGrant(grant, args)
      assert.equal(result.error?.code, 'invalid_input', args.join(' '))
      assert.match(result.error?.message ?? '', /FILECOIN_GRANT/)
    }
  })

  test('rejects --grant flag and --input grant, and redacts --debug', async () => {
    const key = await approvedAsking()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })

    // --grant flag is rejected as a secret and never echoed.
    const asFlag = await invoke(cli, ['login', '--grant', grant], { env })
    const asFlagJson = assertContract(asFlag) as Result
    assert.equal(asFlagJson.error?.code, 'invalid_input')
    assert.match(asFlagJson.error?.message ?? '', /FILECOIN_GRANT/)
    assert.ok(!JSON.stringify(asFlagJson).includes(grant))
    assert.ok(!asFlag.stderr.includes(grant))

    // --input cannot supply a secret either.
    const asInput = await invoke(cli, ['login', '--input', '-'], {
      env,
      stdin: JSON.stringify({ grant }),
    })
    const asInputJson = assertContract(asInput) as Result
    assert.equal(asInputJson.error?.code, 'invalid_input')
    assert.ok(!JSON.stringify(asInputJson).includes(grant))
    assert.ok(!asInput.stderr.includes(grant))

    // Refused FILECOIN_GRANT with --debug never leaks the Grant text.
    const badGrant = 'fgr1_BAD_SECRET_GRANT_999'
    const badDebug = await invoke(cli, ['login', '--debug'], {
      env: { ...env, FILECOIN_GRANT: badGrant },
    })
    const badDebugJson = assertContract(badDebug) as Result
    assert.equal(badDebugJson.error?.code, 'grant_refused')
    assert.match(badDebug.stderr, /grant = <redacted> \(env:FILECOIN_GRANT\)/)
    assert.ok(!JSON.stringify(badDebugJson).includes(badGrant))
    assert.ok(!badDebug.stderr.includes(badGrant))

    // Successful FILECOIN_GRANT with --debug redacts the Grant on stderr.
    const okDebug = await invoke(cli, ['login', '--debug'], {
      env: { ...env, FILECOIN_GRANT: grant },
    })
    const okDebugJson = assertContract(okDebug) as Result
    assert.equal(
      okDebugJson.error,
      undefined,
      String(okDebugJson.error?.message)
    )
    assert.match(okDebug.stderr, /grant = <redacted> \(env:FILECOIN_GRANT\)/)
    assert.ok(!JSON.stringify(okDebugJson).includes(grant))
    assert.ok(!okDebug.stderr.includes(grant))
  })
})

describe('review round 1', () => {
  test('a pasted Grant answers a request it narrows', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos/2026',
    })
    const result = await loginGrant(grant)
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().grantRequest, undefined)
    // A bare login asks the console for nothing more.
    assert.equal((await login()).error, undefined)
  })

  test('a new key without addPieces drops the inherited request', async () => {
    await login(['--encrypt'])
    const result = await login(['--fresh', '--scopes', 'createDataSet'])
    assert.equal(result.error?.code, 'login_pending')
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('node'), null)
    assert.equal(url.searchParams.get('pubkey'), null)
    assert.equal(saved().grantRequest, undefined)
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --check'],
    ])
  })

  test('a partial approval is permission_denied before any Grant', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, ['createDataSet'])
    const result = await login()
    assert.equal(result.error?.code, 'permission_denied')

    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const imported = await loginGrant(grant)
    assert.equal(imported.error?.code, 'permission_denied')
    assert.equal(saved().grants, undefined, 'the Grant is not saved')
  })

  test('FILECOIN_GRANT on a key that holds no scope saves nothing', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, ['terminateService'])
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'session_expired')
    assert.equal(saved().grants, undefined)
  })

  test('--check confirms an approved key that waits for a Grant, every time', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    const first = await login(['--check'])
    const second = await login(['--check'])
    assert.equal(first.error, undefined, String(first.error?.message))
    assert.equal(second.error, undefined, String(second.error?.message))
    // The request stays for a later login.
    assert.equal(saved().grantRequest?.node, 'groupKey')
    assert.equal((await login()).error?.code, 'login_pending')
  })

  test('a refused Grant asks again for the same group, quoted', async () => {
    const key = await approvedAsking(['--group', 'my photos/2026'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      ownerKey: STRANGER_KEY,
    })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'grant_refused')
    assert.deepEqual(steps(result), [
      [
        'agent',
        "filecoin login --network calibration --group 'my photos/2026'",
      ],
    ])
    assert.equal(
      encryptCommand('mainnet', "it's"),
      "filecoin login --network mainnet --group 'it'\\''s'"
    )
  })

  test('a Grant that expires past any date is refused, not an internal error', async () => {
    const key = await approvedAsking()
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      expires: 9_000_000_000_000,
    })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'grant_refused')
    assert.equal(result.error?.details?.reason, 'bad-expires')
  })

  test('a paste never saves over a key replaced while the prompt waited', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    prompts.grant = async () => {
      // Another terminal runs filecoin login --fresh meanwhile.
      await login(['--fresh'])
      return grant
    }
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error?.code, 'session_conflict')
    assert.notEqual(saved().address, key.address, 'the new key stays')
    assert.equal(saved().grants, undefined)
  })

  test('a prompt closed without an answer leaves the login pending', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    prompts.grant = () => Promise.resolve(undefined)
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error?.code, 'login_pending')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
  })

  test('the paste prompt reads a line, ends on EOF, and stops on abort', async () => {
    const output = new PassThrough()
    output.resume()
    const line = new PassThrough()
    const answer = prompts.grant(new AbortController().signal, {
      input: line,
      output,
    })
    line.end('fgr1_abc\n')
    assert.equal(await answer, 'fgr1_abc')

    const empty = new PassThrough()
    const eof = prompts.grant(new AbortController().signal, {
      input: empty,
      output,
    })
    empty.end()
    assert.equal(await eof, undefined)

    // Text that no newline ends is still the answer.
    const unended = new PassThrough()
    const last = prompts.grant(new AbortController().signal, {
      input: unended,
      output,
    })
    unended.end('fgr1_no_newline')
    assert.equal(await last, 'fgr1_no_newline')

    const controller = new AbortController()
    const open = new PassThrough()
    const aborted = prompts.grant(controller.signal, { input: open, output })
    controller.abort(new Error('stop'))
    await assert.rejects(aborted)
  })

  test('a new key inherits the widest Grant the old key held', () => {
    const later = new Date(Date.now() + 86_400_000).toISOString()
    const earlier = new Date(0).toISOString()
    const grant = (node: string, expiresAt = later) => ({
      text: 'x',
      node,
      expiresAt,
    })
    assert.equal(widestNode([grant('group:a'), grant('groupKey')]), 'groupKey')
    assert.equal(widestNode([grant('group:a/b'), grant('group:c')]), 'group:c')
    assert.equal(
      widestNode([grant('groupKey', earlier), grant('group:a')]),
      'group:a'
    )
    assert.equal(widestNode(undefined), undefined)
  })
})

describe('review round 2', () => {
  /** Run an interactive `filecoin login` whose prompt runs `paste`. */
  async function pasting(paste: () => Promise<string>): Promise<Result> {
    prompts.grant = paste
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    return assertContract(done) as Result
  }

  test('--encrypt on a key whose request lacks the --scopes asks for --fresh', async () => {
    await login(['--scopes', 'createDataSet'])
    const key = saved()
    approve(key.address, ['createDataSet', 'addPieces'])
    assert.equal((await login(['--check'])).error, undefined)
    const result = await login(['--encrypt', '--scopes', 'addPieces'])
    assert.equal(result.error?.code, 'session_conflict')
    assert.equal(saved().grantRequest, undefined, 'no link without addPieces')
    assert.equal(
      steps(result)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --scopes addPieces --encrypt'
    )
  })

  test('--encrypt checks every scope of the key, not only --scopes', async () => {
    await login()
    const key = saved()
    approve(key.address, ['addPieces'])
    assert.equal((await login(['--check'])).error?.code, 'permission_denied')
    const result = await login(['--encrypt', '--scopes', 'addPieces'])
    assert.equal(result.error?.code, 'permission_denied')
    assert.equal(saved().grantRequest, undefined)
  })

  test('an inherited request on a key without addPieces is left out', async () => {
    await login(['--encrypt'])
    approve(saved().address, ['createDataSet'])
    assert.equal((await login()).error?.code, 'permission_denied')
    const result = await login(['--scopes', 'createDataSet'])
    assert.equal(result.error, undefined, String(result.error?.message))
  })

  test('expired Grants of an old group key give way to a new one', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await loginGrant(await makeGrant({ sessionKey, group: 'a' }))
    const session = saved()
    config().set('sessions.calibration', {
      ...session,
      grants: session.grants?.map((g) => ({
        ...g,
        expiresAt: new Date(0).toISOString(),
      })),
    })
    const next = await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY })
    const result = await loginGrant(next)
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().groupKeyId, OTHER_GROUP_KEY)
    assert.deepEqual(
      saved().grants?.map((g) => g.text),
      [next]
    )
  })

  test('a live Grant of another group key asks the user before --fresh', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await loginGrant(await makeGrant({ sessionKey }))
    const other = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'x',
    })
    const result = await loginGrant(other)
    assert.equal(result.error?.details?.reason, 'wrong-group-key')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --fresh --group x'],
    ])
  })

  test('a paste after a revoke and a logout writes nothing back', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await pasting(async () => {
      approve(key.address, ['createDataSet'], 0n)
      await invoke(cli, ['logout', '--json'], { env })
      return grant
    })
    assert.equal(result.error?.code, 'auth_required')
    assert.equal(config().get('sessions.calibration'), undefined)
    assert.equal(config().get('forgotten.calibration')?.address, key.address)
  })

  test('Grant imports at once keep every Grant', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    const groups = ['a', 'b', 'c', 'd', 'e', 'f']
    const grants = await Promise.all(
      groups.map((group) => makeGrant({ sessionKey, group }))
    )
    const results = await Promise.all(grants.map((grant) => loginGrant(grant)))
    for (const result of results) {
      assert.equal(result.error, undefined, String(result.error?.message))
    }
    assert.deepEqual(
      saved()
        .grants?.map((g) => g.node)
        .sort(),
      groups.map((group) => `group:${group}`)
    )
  })

  test('a pasted Grant for another group is saved, and the login still waits', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const docs = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    const result = await pasting(() => Promise.resolve(docs))
    assert.equal(result.error?.code, 'login_pending')
    assert.match(result.error?.message ?? '', /group docs.*group photos/)
    assert.equal(saved().grants?.[0]?.node, 'group:docs')
    assert.equal(saved().grantRequest?.node, 'group:photos')
    // FILECOIN_GRANT imports any group.
    const other = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'music',
    })
    assert.equal((await loginGrant(other)).error, undefined)
  })

  test('a refused renewal keeps the group of the Grant it renews', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const sessionKey = key.privateKey as Hex
    await loginGrant(await makeGrant({ sessionKey, group: 'photos' }))
    assert.equal(saved().grantRequest, undefined)
    const expired = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW - 60,
    })
    const result = await loginGrant(expired)
    assert.equal(result.error?.details?.reason, 'expired')
    assert.deepEqual(steps(result), [
      ['agent', 'filecoin login --network calibration --group photos'],
    ])
  })

  test('a conflicting key steps to a --fresh login that asks for the Grant', async () => {
    await login()
    const result = await login([
      '--group',
      'photos/2026',
      '--scopes',
      'addPieces',
      '--scopes',
      'terminateService',
    ])
    assert.equal(result.error?.code, 'session_conflict')
    assert.equal(
      steps(result)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --scopes addPieces --scopes terminateService --group photos/2026'
    )
  })

  test('FILECOIN_GRANT treats a bad-expires Grant the same in status and use', async () => {
    const sessionKey = generatePrivateKey()
    const far = await makeGrant({ sessionKey, expires: 9_000_000_000_000 })
    const other = await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY })
    const creds = {
      privateKey: sessionKey,
      rootAddress: OWNER,
      source: 'env' as const,
    }
    const both = createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
      sessionKey,
      rootAddress: OWNER,
      grant: `${far},${other}`,
    })
    const status = await describeGrants(both, creds)
    assert.equal(status?.groupKeyId, OTHER_GROUP_KEY)
    assert.deepEqual(
      status?.grants.map((g) => [g.state, g.reason]),
      [
        ['refused', 'bad-expires'],
        ['valid', undefined],
      ]
    )
    assert.equal((await resolveGrants(both, creds))?.grants.length, 1)
    const lone = createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
      sessionKey,
      rootAddress: OWNER,
      grant: far,
    })
    await assert.rejects(resolveGrants(lone, creds), (e) => {
      assert.ok(isCliError(e))
      assert.deepEqual(e.details, { reason: 'bad-expires' })
      return true
    })
  })

  test('human status names a refused Grant that says nothing as a grant', () => {
    const human = status.human as (data: unknown) => string
    const text = human({
      network: 'calibration',
      session: {
        state: 'active',
        encryption: {
          source: 'env',
          grants: [
            { state: 'refused', reason: 'not-a-grant' },
            { state: 'valid', expiresAt: '2027-01-01T00:00:00.000Z' },
          ],
        },
      },
    })
    assert.match(text, /^ {2}grant: refused \(not-a-grant\)$/m)
    assert.match(text, /^ {2}group key: valid until 2027/m)
  })
})

describe('review round 3', () => {
  test('a human waiting to paste a Grant gets no status line under the prompt', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    prompts.grant = () => Promise.resolve(grant)
    const done = await invoke(cli, ['login', '--no-open'], { env, tty: true })
    assert.equal(done.exitCode, 0, done.stderr)
    assert.match(done.stderr, /Waiting for approval on chain…/)
    assert.ok(!done.stderr.includes('\x1b[2K'), 'no status line to clear')
  })

  test('a --check that ran beside an import keeps the imported Grant', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    assert.equal((await login(['--check'])).error, undefined)
    let imported: Result | undefined
    // The import runs while --check waits for its scope read.
    hooks.beforeCall = async () => {
      imported = await loginGrant(grant)
    }
    const checked = await login(['--check'])
    assert.equal(checked.error, undefined, String(checked.error?.message))
    assert.equal(imported?.error, undefined, String(imported?.error?.message))
    assert.equal(saved().grants?.[0]?.node, 'group:photos')
    assert.equal(saved().grantRequest, undefined)
  })

  test('a paste answers the request its prompt showed', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const docs = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    const result = await (async () => {
      prompts.grant = async () => {
        // Another login asks for docs while this prompt waits.
        await login(['--group', 'docs'])
        return docs
      }
      const done = await invoke(cli, ['login', '--no-open', '--json'], {
        env,
        tty: true,
      })
      return assertContract(done) as Result
    })()
    assert.equal(result.error?.code, 'login_pending')
    assert.match(result.error?.message ?? '', /asked for group photos/)
  })

  test('a conflict step asks for no Grant without addPieces', async () => {
    await login(['--encrypt'])
    const result = await login(['--scopes', 'terminateService'])
    assert.equal(result.error?.code, 'session_conflict')
    assert.equal(
      steps(result)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --scopes terminateService'
    )
  })

  test('permission_denied keeps the group in its --fresh step', async () => {
    await login()
    approve(saved().address, ['addPieces'])
    assert.equal((await login(['--check'])).error?.code, 'permission_denied')
    hooks.calls = 0
    const result = await login(['--group', 'photos', '--scopes', 'addPieces'])
    assert.equal(result.error?.code, 'permission_denied')
    assert.equal(hooks.calls, 1, 'one read of every scope')
    assert.equal(
      steps(result)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --group photos'
    )
  })

  test('FILECOIN_GRANT on a pending key that holds no scope steps to --fresh', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, ['terminateService'])
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'session_expired')
    assert.equal(
      steps(result)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --encrypt'
    )
  })

  test('FILECOIN_GRANT on a pending key that asked for no Grant runs again after approval', async () => {
    await login()
    const key = saved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const result = await loginGrant(grant)
    assert.equal(result.error?.code, 'login_pending')
    assert.doesNotMatch(result.error?.message ?? '', /Grant/)
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('node'), null)
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.match(result.next?.[1]?.description ?? '', /FILECOIN_GRANT/)
    approve(key.address, DEFAULT_SCOPES)
    assert.equal((await loginGrant(grant)).error, undefined)
  })
})

describe('review round 4', () => {
  test('a save never pairs the key with an owner another login saved', async () => {
    await login()
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    assert.equal((await login(['--check'])).error, undefined)
    const stranger = privateKeyToAccount(STRANGER_KEY).address
    hooks.beforeCall = () => {
      config().set('sessions.calibration', {
        ...saved(),
        rootAddress: stranger,
      })
      return Promise.resolve()
    }
    const result = await login(['--check'])
    assert.equal(result.error?.code, 'session_conflict')
    assert.equal(saved().rootAddress, stranger)
  })

  test('a Grant imported during the wait ends the login without a prompt', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    hooks.beforeCall = async () => {
      await loginGrant(grant)
    }
    prompts.grant = () => Promise.reject(new Error('no prompt expected'))
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().grants?.length, 1)
  })

  test('the prompt answers the request its link showed, after a wait', async () => {
    await login(['--group', 'photos'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const photos = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    hooks.beforeCall = async () => {
      // Another login asks for docs while this one waits.
      await login(['--group', 'docs'])
    }
    prompts.grant = () => Promise.resolve(photos)
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error, undefined, String(result.error?.message))
  })

  test('a request answered by a concurrent import is not saved again', async () => {
    await login()
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    assert.equal((await login(['--check'])).error, undefined)
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    hooks.beforeCall = async () => {
      await loginGrant(grant)
    }
    const result = await login(['--group', 'photos'])
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().grantRequest, undefined)
    assert.equal(saved().grants?.[0]?.node, 'group:photos')
  })

  test('a refusal for a key without addPieces asks for a key with it', async () => {
    await login(['--scopes', 'schedulePieceRemovals'])
    const key = saved()
    approve(key.address, ['schedulePieceRemovals'])
    assert.equal((await login(['--check'])).error, undefined)
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      chainId: MAINNET,
    })
    const result = await loginGrant(grant)
    assert.equal(result.error?.details?.reason, 'wrong-network')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      [
        'agent',
        'filecoin login --network calibration --fresh --scopes schedulePieceRemovals --scopes addPieces --encrypt',
      ],
    ])
  })
})

describe('Grants of a session', () => {
  test('covers: a group key Grant opens every group, a group its subgroups', () => {
    assert.ok(covers('groupKey', 'group:a'))
    assert.ok(covers('group:a', 'group:a/b'))
    assert.ok(covers('group:a', 'group:a'))
    assert.ok(!covers('group:a', 'group:ab'))
    assert.ok(!covers('group:a', 'groupKey'))
  })

  test('holdsGrant skips an expired Grant', () => {
    const grants = [
      { text: 'x', node: 'group:a', expiresAt: new Date(0).toISOString() },
    ]
    assert.ok(!holdsGrant({ grants }, 'group:a'))
    assert.ok(holdsGrant({ grants }, 'group:a', -1))
  })

  /** An app for a session key from the environment and `FILECOIN_GRANT`. */
  async function envApp(sessionKey: Hex, grant: string) {
    return createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
      sessionKey,
      rootAddress: OWNER,
      grant,
    })
  }

  const credentials = (privateKey: Hex) => ({
    privateKey,
    rootAddress: OWNER,
    source: 'env' as const,
  })

  test('FILECOIN_GRANT takes comma-separated Grants of one group key', async () => {
    const sessionKey = generatePrivateKey()
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const app = await envApp(sessionKey, `${a},\n ${b}`)
    assert.deepEqual(await resolveGrants(app, credentials(sessionKey)), {
      source: 'env',
      groupKeyId: GROUP_KEY,
      grants: [a, b],
    })
  })

  test('FILECOIN_GRANT skips a Grant that fails while another opens', async () => {
    const sessionKey = generatePrivateKey()
    const good = await makeGrant({ sessionKey })
    const expired = await makeGrant({ sessionKey, expires: NOW - 60 })
    const app = await envApp(sessionKey, `${expired},${good}`)
    const held = await resolveGrants(app, credentials(sessionKey))
    assert.deepEqual(held?.grants, [good])

    const status = await describeGrants(app, credentials(sessionKey))
    assert.equal(status?.source, 'env')
    assert.equal(status?.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      status?.grants.map((g) => g.state),
      ['expired', 'valid']
    )
  })

  test('FILECOIN_GRANT refuses Grants of two group keys, or none that opens', async () => {
    const sessionKey = generatePrivateKey()
    const mixed = await envApp(
      sessionKey,
      [
        await makeGrant({ sessionKey }),
        await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY }),
      ].join(',')
    )
    await assert.rejects(resolveGrants(mixed, credentials(sessionKey)), (e) => {
      assert.ok(isCliError(e))
      assert.equal(e.code, 'grant_refused')
      assert.deepEqual(e.details, { reason: 'wrong-group-key' })
      // filecoin login can't replace FILECOIN_GRANT, so the user does.
      assert.deepEqual(
        e.next?.map((step) => [step.by, step.command]),
        [['user', undefined]]
      )
      return true
    })
    assert.deepEqual(
      (await describeGrants(mixed, credentials(sessionKey)))?.grants.map(
        (g) => [g.state, g.reason]
      ),
      [
        ['valid', undefined],
        ['refused', 'wrong-group-key'],
      ]
    )
    const none = await envApp(sessionKey, ',')
    assert.deepEqual(
      (await describeGrants(none, credentials(sessionKey)))?.grants,
      [{ state: 'refused', reason: 'no-grant' }]
    )
    const stranger = await envApp(
      sessionKey,
      await makeGrant({ sessionKey, ownerKey: STRANGER_KEY })
    )
    await assert.rejects(
      resolveGrants(stranger, credentials(sessionKey)),
      (e) => isCliError(e) && e.code === 'grant_refused'
    )
    const status = await describeGrants(stranger, credentials(sessionKey))
    assert.deepEqual(status?.grants, [
      {
        expiresAt: status?.grants[0]?.expiresAt,
        state: 'refused',
        reason: 'wrong-owner',
      },
    ])
  })

  test('a saved session reports its saved Grants', async () => {
    const key = await approvedAsking()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    await loginGrant(grant)
    const app = createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
    })
    const creds = {
      privateKey: key.privateKey as Hex,
      rootAddress: OWNER,
      source: 'config' as const,
    }
    assert.deepEqual(await resolveGrants(app, creds), {
      source: 'config',
      groupKeyId: GROUP_KEY,
      grants: [grant],
    })
    const status = await describeGrants(app, creds)
    assert.equal(status?.grants[0]?.state, 'valid')
    assert.equal(status?.grants[0]?.group, undefined)
    // A session key from the environment never uses the saved Grants.
    assert.equal(
      await resolveGrants(app, { ...creds, source: 'env' }),
      undefined
    )
  })
})
