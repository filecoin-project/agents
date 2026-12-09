/**
 * Runs `filecoin login --encrypt`/`--group`, `filecoin grants ls`,
 * `filecoin grants request`, and `filecoin grants import` in process against
 * the fake session-key registry, with Grants issued as the Filecoin Pay
 * console issues them. Also covers `--grant` / `FILECOIN_GRANT` overrides.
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
  grantRequestCommand,
  holdsGrant,
  resolveGrants,
  widestNode,
} from '../src/auth/grants.ts'
import { prompts } from '../src/auth/prompt.ts'
import { DEFAULT_SCOPES } from '../src/auth/scopes.ts'
import { loginCommand } from '../src/auth/session.ts'
import { cli } from '../src/cli.ts'
import { ls as grantsLs } from '../src/commands/grants/ls.ts'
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
    source?: string
    groupKeyId?: string
    grants?: {
      group?: string
      expiresAt?: string
      state?: string
      reason?: string
    }[]
    pendingRequest?: { group?: string; url: string }
    encryption?: {
      groupKeyId: string
      grants: { group?: string; expiresAt: string }[]
    }
  }
  error?: { code: string; message: string; details?: Record<string, unknown> }
  next?: { by: string; command?: string; description?: string }[]
}

/** Runs `filecoin login` with `args` and returns the asserted JSON result. */
async function login(
  args: string[] = [],
  extraEnv: Record<string, string> = {}
): Promise<Result> {
  const result = await invoke(cli, ['login', ...args], {
    env: { ...env, ...extraEnv },
  })
  return assertContract(result) as Result
}

/** Runs `filecoin grants <subcommand>` and returns the asserted JSON result. */
async function grantsCmd(
  args: string[],
  extraEnv: Record<string, string> = {}
): Promise<Result> {
  const result = await invoke(cli, ['grants', ...args], {
    env: { ...env, ...extraEnv },
  })
  return assertContract(result) as Result
}

/** Run an interactive `filecoin login` whose paste prompt runs `paste`. */
async function pasting(
  paste: () => Promise<string | undefined>,
  args: string[] = []
): Promise<Result> {
  prompts.grant = paste
  const done = await invoke(cli, ['login', ...args, '--no-open', '--json'], {
    env,
    tty: true,
  })
  return assertContract(done) as Result
}

/** The steps of a result, as `[by, command]` pairs. */
const steps = (result: Result) =>
  result.next?.map((step) => [step.by, step.command])

const CHECK = 'filecoin login --network calibration --check'
const IMPORT = 'filecoin grants import --network calibration <fgr1_…>'

/** Start a login with `args`, approve and confirm it, and return its key. */
async function approved(args: string[] = []): Promise<StoredSession> {
  const first = await login(args)
  assert.equal(first.error?.code, 'login_pending')
  const key = saved()
  approve(key.address, DEFAULT_SCOPES)
  assert.equal((await login(['--check'])).error, undefined)
  return saved()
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
      ['agent', CHECK],
      ['agent', IMPORT],
    ])
    assert.equal(key.grantRequest?.node, 'groupKey')
  })

  test('--group asks for one group and implies --encrypt', async () => {
    const result = await login(['--group', 'photos/2026'])
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('node'), 'group:photos/2026')
    assert.equal(saved().grantRequest?.node, 'group:photos/2026')
  })

  test('refuses invalid group paths', async () => {
    for (const group of ['a//b', '/a', 'a/ b', 'Team/a', 'caf\u00e9']) {
      const result = await login(['--group', group])
      assert.equal(result.error?.code, 'invalid_input', group)
    }
  })

  test('allows --encrypt without addPieces (e.g. read-only keys)', async () => {
    const result = await login(['--encrypt', '--scopes', 'createDataSet'])
    assert.equal(result.error?.code, 'login_pending')
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.searchParams.get('scopes'), 'createDataSet')
    assert.equal(url.searchParams.get('node'), 'groupKey')
    assert.equal(saved().grantRequest?.node, 'groupKey')
  })

  test('rejects --grant as an unknown flag and ignores ambient FILECOIN_GRANT', async () => {
    const unknown = await login(['--grant', 'fgr1_x'])
    assert.equal(unknown.error?.code, 'invalid_input')

    const key = await approved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const res = await login([], { FILECOIN_GRANT: grant })
    assert.equal(res.error, undefined, String(res.error?.message))
    assert.equal(saved().grants, undefined, 'ambient FILECOIN_GRANT not saved')
  })

  test('refuses --check with --encrypt or --group', async () => {
    for (const args of [['--encrypt'], ['--group', 'a']]) {
      const result = await login(['--check', ...args])
      assert.equal(result.error?.code, 'invalid_input', args.join(' '))
    }
  })

  test('a bare login or widening while pending keeps the same key and Grant request', async () => {
    await login(['--group', 'a'])
    const key = saved()
    const again = await login()
    assert.equal(again.error?.code, 'login_pending')
    assert.equal(
      new URL(String(again.error?.details?.url)).searchParams.get('node'),
      'group:a'
    )
    assert.equal(saved().address, key.address)

    const widened = await login([
      '--group',
      'photos/2026',
      '--scopes',
      'terminateService',
    ])
    assert.equal(widened.error?.code, 'login_pending')
    assert.equal(saved().address, key.address)
    const widenedUrl = new URL(String(widened.error?.details?.url))
    assert.equal(
      widenedUrl.searchParams.get('scopes'),
      'createDataSet,addPieces,schedulePieceRemovals,terminateService'
    )
    assert.equal(widenedUrl.searchParams.get('node'), 'group:photos/2026')
  })

  test('replacing an expired key inherits the Grant request even without addPieces', async () => {
    await login(['--group', 'a'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES, 0n)
    config().set('sessions.calibration', { ...key, rootAddress: OWNER })

    const renewed = await login()
    assert.equal(renewed.error?.code, 'login_pending')
    const url = new URL(String(renewed.error?.details?.url))
    assert.notEqual(saved().address, key.address)
    assert.equal(url.searchParams.get('node'), 'group:a')
    assert.notEqual(url.searchParams.get('pubkey'), key.grantRequest?.pubkey)

    // Without addPieces, the inherited Grant request is still kept.
    const nextKey = saved()
    approve(nextKey.address, DEFAULT_SCOPES, 0n)
    config().set('sessions.calibration', { ...nextKey, rootAddress: OWNER })
    const noAdd = await login(['--scopes', 'createDataSet'])
    assert.equal(noAdd.error?.code, 'login_pending')
    const noAddUrl = new URL(String(noAdd.error?.details?.url))
    assert.equal(noAddUrl.searchParams.get('scopes'), 'createDataSet')
    assert.equal(noAddUrl.searchParams.get('node'), 'group:a')
    assert.equal(saved().grantRequest?.node, 'group:a')
    assert.deepEqual(steps(noAdd), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', IMPORT],
    ])
  })

  test('login --encrypt on an approved key without the Grant points to filecoin grants request', async () => {
    const key = await approved()

    const result = await login(['--encrypt'])
    assert.equal(result.error?.code, 'session_conflict')
    assert.match(result.error?.message ?? '', /filecoin grants request/)
    assert.deepEqual(steps(result), [
      ['agent', 'filecoin grants request --network calibration'],
    ])
    assert.equal(saved().address, key.address)
    assert.equal(saved().grantRequest, undefined)

    const grouped = await login(['--group', 'photos/2026'])
    assert.equal(grouped.error?.code, 'session_conflict')
    assert.deepEqual(steps(grouped), [
      [
        'agent',
        'filecoin grants request --network calibration --group photos/2026',
      ],
    ])
  })

  test('login --encrypt on an approved key that already holds a covering Grant succeeds', async () => {
    const key = await approved(['--encrypt'])
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)

    const again = await login(['--group', 'photos'])
    assert.equal(again.error, undefined, String(again.error?.message))
    assert.equal(again.data?.encryption?.groupKeyId, GROUP_KEY)
  })

  test('bare login and --check confirm an approved key idempotently while keeping grantRequest', async () => {
    await login(['--group', 'photos'])
    approve(saved().address, DEFAULT_SCOPES)
    for (const args of [['--check'], ['--check'], [], []]) {
      const res = await login(args)
      assert.equal(res.error, undefined, String(res.error?.message))
      assert.equal(saved().grantRequest?.node, 'group:photos')
    }
  })

  test('non-interactive login --encrypt returns grant_pending idempotently once approved', async () => {
    await login(['--group', 'a'])
    approve(saved().address, DEFAULT_SCOPES)
    // Asking for a different group points to grants request instead of returning group:a.
    const other = await login(['--group', 'b'])
    assert.equal(other.error?.code, 'session_conflict')
    assert.deepEqual(steps(other), [
      ['agent', 'filecoin grants request --network calibration --group b'],
    ])
    const first = await login(['--group', 'a'])
    const second = await login(['--group', 'a'])
    assert.equal(first.error?.code, 'grant_pending')
    assert.equal(second.error?.code, 'grant_pending')
    assert.equal(first.error?.details?.url, second.error?.details?.url)
    assert.equal(saved().rootAddress, OWNER)
    assert.deepEqual(steps(first), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
  })

  test('a human pastes the Grant at a prompt once the owner approves', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    let asked = 0
    const result = await pasting(() => {
      asked += 1
      return Promise.resolve(`  ${grant}\n`)
    })
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(asked, 1)
    assert.equal(result.data?.encryption?.groupKeyId, GROUP_KEY)
    assert.equal(saved().grants?.[0]?.text, grant)
    assert.equal(saved().grantRequest, undefined)
  })

  test('a closed prompt returns grant_pending and re-running login --encrypt prompts again', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)

    const first = await pasting(() => Promise.resolve(undefined), ['--encrypt'])
    assert.equal(first.error?.code, 'grant_pending')
    assert.equal(saved().rootAddress, OWNER)
    assert.deepEqual(steps(first), [
      ['user', undefined],
      ['agent', IMPORT],
    ])

    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    let asked = 0
    const second = await pasting(() => {
      asked += 1
      return Promise.resolve(grant)
    }, ['--encrypt'])
    assert.equal(second.error, undefined, String(second.error?.message))
    assert.equal(asked, 1)
    assert.equal(saved().grantRequest, undefined)
  })

  test('a pasted Grant for another group is saved while login stays grant_pending', async () => {
    await login(['--group', 'photos'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const docs = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    const result = await pasting(() => Promise.resolve(docs))
    assert.equal(result.error?.code, 'grant_pending')
    assert.match(result.error?.message ?? '', /group docs.*group photos/)
    assert.equal(saved().grants?.[0]?.node, 'group:docs')
    assert.equal(saved().grantRequest?.node, 'group:photos')
  })

  test('a paste never saves over a key replaced by logout + login or removed by logout', async () => {
    await login(['--encrypt'])
    const firstKey = saved()
    approve(firstKey.address, DEFAULT_SCOPES)
    const firstGrant = await makeGrant({
      sessionKey: firstKey.privateKey as Hex,
    })
    const replaced = await pasting(async () => {
      await invoke(cli, ['logout', '--json'], { env })
      await login(['--encrypt'])
      return firstGrant
    })
    assert.equal(replaced.error?.code, 'session_conflict')
    assert.notEqual(saved().address, firstKey.address, 'the new key stays')
    assert.equal(saved().grants, undefined)

    const secondKey = saved()
    approve(secondKey.address, DEFAULT_SCOPES)
    const secondGrant = await makeGrant({
      sessionKey: secondKey.privateKey as Hex,
    })
    const loggedOut = await pasting(async () => {
      await invoke(cli, ['logout', '--json'], { env })
      return secondGrant
    })
    assert.equal(loggedOut.error?.code, 'auth_required')
    assert.equal(config().get('sessions.calibration'), undefined)
    assert.equal(
      config().get('forgotten.calibration')?.address,
      secondKey.address
    )
  })

  test('re-authorizing on partial approval, lapsed scope, or --days keeps the key and Grant', async () => {
    await login(['--encrypt'])
    const key = saved()
    const sessionKey = key.privateKey as Hex
    approve(key.address, ['addPieces'])
    assert.equal((await login()).error?.code, 'permission_denied')
    assert.equal(saved().address, key.address)

    // Save a broader groupKey Grant before requesting narrower photos during re-auth.
    assert.equal(
      (await grantsCmd(['import', await makeGrant({ sessionKey })])).error,
      undefined
    )

    // Re-authorizing with --group keeps the same key in one RPC.
    hooks.calls = 0
    const reauth = await login(['--group', 'photos'])
    assert.equal(reauth.error?.code, 'login_pending')
    assert.equal(hooks.calls, 1, 'one read of every scope')
    assert.equal(saved().address, key.address)
    assert.equal(
      new URL(String(reauth.error?.details?.url)).searchParams.get('node'),
      'group:photos'
    )
    assert.deepEqual(steps(reauth), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', IMPORT],
    ])

    // Once scopes are live, retrying still waits for the narrower photos Grant.
    approve(key.address, DEFAULT_SCOPES)
    const retry = await login(['--group', 'photos'])
    assert.equal(retry.error?.code, 'grant_pending')
    const retryUrl = new URL(String(retry.error?.details?.url))
    assert.equal(retryUrl.searchParams.get('scopes'), null)
    assert.equal(retryUrl.searchParams.get('node'), 'group:photos')

    // Changing --days updates the same key in place and preserves saved Grants.
    const daysUpdate = await login(['--days', '90'])
    assert.equal(daysUpdate.error?.code, 'login_pending')
    const daysUrl = new URL(String(daysUpdate.error?.details?.url))
    assert.equal(
      daysUrl.searchParams.get('authorize'),
      key.address.toLowerCase()
    )
    assert.equal(daysUrl.searchParams.get('days'), '90')
    assert.equal(saved().address, key.address)
    assert.equal(saved().grants?.length, 1)
  })

  test('resuming a pending Grant persists live scope changes and uses a Grant-only link', async () => {
    await login(['--scopes', 'createDataSet', '--scopes', 'addPieces'])
    const key = saved()
    approve(key.address, ['createDataSet', 'addPieces'])
    assert.equal((await login(['--check'])).error, undefined)

    assert.equal(
      (await login(['--scopes', 'terminateService', '--group', 'photos'])).error
        ?.code,
      'login_pending'
    )
    const cancelled = await pasting(
      () => Promise.resolve(undefined),
      [
        '--scopes',
        'createDataSet',
        '--scopes',
        'addPieces',
        '--group',
        'photos',
      ]
    )
    assert.equal(cancelled.error?.code, 'grant_pending')
    const url = new URL(String(cancelled.error?.details?.url))
    assert.equal(url.searchParams.get('scopes'), null)
    assert.equal(url.searchParams.get('node'), 'group:photos')
    assert.deepEqual(saved().scopes, ['createDataSet', 'addPieces'])

    approve(key.address, ['terminateService'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    const done = await pasting(
      () => Promise.resolve(grant),
      ['--scopes', 'terminateService', '--group', 'photos']
    )
    assert.equal(done.error, undefined, String(done.error?.message))
    assert.deepEqual(saved().scopes, [
      'createDataSet',
      'addPieces',
      'terminateService',
    ])
  })
})

describe('filecoin grants request', () => {
  test('requests a Grant offline (0 RPCs) with a Grant-only link and returns grant_pending for agents', async () => {
    const key = await approved()
    hooks.requests = 0
    const result = await grantsCmd(['request'])
    assert.equal(hooks.requests, 0, 'grants request makes no chain RPC')
    assert.equal(result.error?.code, 'grant_pending')
    assert.match(result.error?.message ?? '', /waiting for a group key Grant/)
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.pathname, '/console/setup')
    assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
    assert.equal(url.searchParams.get('scopes'), null)
    assert.equal(url.searchParams.get('node'), 'groupKey')
    assert.equal(url.searchParams.get('maxdepth'), '0')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.equal(saved().grantRequest?.node, 'groupKey')
  })

  test('always generates a console link even when a live Grant already covers the target', async () => {
    const key = await approved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)

    const renew = await grantsCmd(['request'])
    assert.equal(renew.error?.code, 'grant_pending')
    assert.equal(saved().grantRequest?.node, 'groupKey')

    const narrow = await grantsCmd(['request', '--group', 'photos/2026'])
    assert.equal(narrow.error?.code, 'grant_pending')
    const url = new URL(String(narrow.error?.details?.url))
    assert.equal(url.searchParams.get('node'), 'group:photos/2026')
    assert.equal(saved().grantRequest?.node, 'group:photos/2026')
  })

  test('a human pastes the Grant at the prompt and gets the saved Grants', async () => {
    const key = await approved()
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    prompts.grant = () => Promise.resolve(grant)
    const done = await invoke(
      cli,
      ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
      { env, tty: true }
    )
    const result = assertContract(done) as Result
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(result.data?.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      result.data?.grants?.map((g) => g.group),
      ['photos']
    )
    assert.equal(saved().grantRequest, undefined)
  })

  test('pasting an unrelated group stays grant_pending and names both groups', async () => {
    const key = await approved()
    const rootGrant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', rootGrant])).error, undefined)
    const otherGrant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    prompts.grant = () => Promise.resolve(otherGrant)
    const done = await invoke(
      cli,
      ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
      { env, tty: true }
    )
    const result = assertContract(done) as Result
    assert.equal(result.error?.code, 'grant_pending')
    assert.match(result.error?.message ?? '', /group docs.*group photos/)
    assert.equal(saved().grantRequest?.node, 'group:photos')
  })

  test('re-pasting an already-saved or shorter-lived Grant keeps grantRequest pending', async () => {
    const key = await approved()
    const sessionKey = key.privateKey as Hex
    const oldGrant = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 10 * 86_400,
    })
    assert.equal((await grantsCmd(['import', oldGrant])).error, undefined)

    // Pasting the already-saved Grant stays grant_pending.
    prompts.grant = () => Promise.resolve(oldGrant)
    const interactive = assertContract(
      await invoke(
        cli,
        ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
        { env, tty: true }
      )
    ) as Result
    assert.equal(interactive.error?.code, 'grant_pending')
    assert.equal(saved().grantRequest?.node, 'group:photos')

    // Offline re-import of the same or a shorter Grant keeps grantRequest open.
    assert.equal((await grantsCmd(['import', oldGrant])).error, undefined)
    assert.equal(saved().grantRequest?.node, 'group:photos')
    const shorter = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 5 * 86_400,
    })
    assert.equal((await grantsCmd(['import', shorter])).error, undefined)
    assert.equal(saved().grantRequest?.node, 'group:photos')

    // A newly issued Grant clears grantRequest.
    const reissued = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 10 * 86_400,
    })
    assert.notEqual(reissued, oldGrant)
    prompts.grant = () => Promise.resolve(reissued)
    const renewed = assertContract(
      await invoke(
        cli,
        ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
        { env, tty: true }
      )
    ) as Result
    assert.equal(renewed.error, undefined, String(renewed.error?.message))
    assert.equal(saved().grantRequest, undefined)
    assert.equal(saved().grants?.[0]?.text, reissued)
  })

  test('missing session points to login --encrypt/--group; pending session points to login --check with 0 RPCs', async () => {
    const noKey = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(noKey.error?.code, 'auth_required')
    assert.deepEqual(steps(noKey), [
      ['agent', 'filecoin login --network calibration --group photos'],
    ])

    // Pending without grantRequest preserves the requested group in next steps.
    await login()
    hooks.requests = 0
    const pendingPlain = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(hooks.requests, 0, 'never polls chain on a pending session')
    assert.equal(pendingPlain.error?.code, 'login_pending')
    assert.deepEqual(steps(pendingPlain), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', 'filecoin grants request --network calibration --group photos'],
    ])

    // Pending with matching grantRequest points straight to grants import.
    await invoke(cli, ['logout', '--json'], { env })
    await login(['--encrypt'])
    hooks.requests = 0
    const pendingGrant = await grantsCmd(['request'])
    assert.equal(hooks.requests, 0)
    assert.equal(pendingGrant.error?.code, 'login_pending')
    assert.deepEqual(steps(pendingGrant), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', IMPORT],
    ])
  })

  test('refuses FILECOIN_SESSION_KEY and invalid group paths', async () => {
    const withEnv = await grantsCmd(['request'], {
      FILECOIN_SESSION_KEY: generatePrivateKey(),
    })
    assert.equal(withEnv.error?.code, 'invalid_input')
    for (const group of ['a//b', '/a', 'a/ b', 'Team/a', 'caf\u00e9']) {
      const bad = await grantsCmd(['request', '--group', group])
      assert.equal(bad.error?.code, 'invalid_input', group)
    }
  })

  test('issues a Grant-only link offline regardless of scopes or expiry and matches grants ls', async () => {
    await login(['--scopes', 'createDataSet'])
    const key = saved()
    approve(key.address, ['createDataSet'])
    assert.equal((await login(['--check'])).error, undefined)

    hooks.requests = 0
    const res = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(hooks.requests, 0)
    assert.equal(res.error?.code, 'grant_pending')
    const url = new URL(String(res.error?.details?.url))
    assert.equal(url.searchParams.get('scopes'), null)
    assert.equal(url.searchParams.get('node'), 'group:photos')

    const listed = await grantsCmd(['ls'])
    assert.equal(listed.data?.pendingRequest?.url, res.error?.details?.url)
    assert.deepEqual(saved().scopes, ['createDataSet'])

    // Expanding scopes keeps the pending grantRequest without forcing addPieces.
    const expanded = await login(['--scopes', 'schedulePieceRemovals'])
    assert.equal(expanded.error?.code, 'login_pending')
    const expandedUrl = new URL(String(expanded.error?.details?.url))
    assert.equal(expandedUrl.searchParams.get('node'), 'group:photos')
    assert.equal(
      expandedUrl.searchParams.get('scopes'),
      'createDataSet,schedulePieceRemovals'
    )

    // Even if on-chain scopes expired, grants request stays offline.
    approve(key.address, ['createDataSet'], 0n)
    hooks.requests = 0
    const expired = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(hooks.requests, 0)
    assert.equal(expired.error?.code, 'grant_pending')
  })
})

describe('filecoin grants import', () => {
  /** Assert that `grants import` refuses `grant` as `reason`. */
  async function refuses(grant: string, reason: string): Promise<Result> {
    const result = await grantsCmd(['import', grant])
    assert.equal(
      result.error?.code,
      'grant_refused',
      String(result.error?.message)
    )
    assert.equal(result.error?.details?.reason, reason)
    return result
  }

  test('imports a Grant by positional or --grant offline (0 RPCs) and clears grantRequest', async () => {
    const key = await approved(['--encrypt'])
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    hooks.requests = 0
    const result = await grantsCmd(['import', grant])
    assert.equal(hooks.requests, 0, 'grants import makes no chain RPC')
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(result.data?.sessionAddress, key.address.toLowerCase())
    assert.equal(result.data?.rootAddress, OWNER.toLowerCase())
    assert.equal(result.data?.groupKeyId, GROUP_KEY)
    assert.deepEqual(result.data?.grants, [
      { expiresAt: saved().grants?.[0]?.expiresAt },
    ])
    const session = saved()
    assert.equal(session.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      session.grants?.map((g) => [g.text, g.node]),
      [[grant, 'groupKey']]
    )
    assert.equal(session.grantRequest, undefined, 'the request is answered')

    const photos = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    const viaFlag = await grantsCmd(['import', '--grant', photos])
    assert.equal(viaFlag.error, undefined, String(viaFlag.error?.message))
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['groupKey', 'group:photos']
    )
  })

  test('a pasted Grant answers a request it narrows', async () => {
    const key = await approved(['--group', 'photos'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos/2026',
    })
    const result = await grantsCmd(['import', grant])
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().grantRequest, undefined)
    assert.equal((await login()).error, undefined)
  })

  test('imports multiple Grants via positionals, repeated --grant, or comma-separated', async () => {
    const key = await approved()
    const sessionKey = key.privateKey as Hex
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const c = await makeGrant({ sessionKey, group: 'c' })
    const d = await makeGrant({ sessionKey, group: 'd' })
    const e = await makeGrant({ sessionKey, group: 'e' })

    assert.equal((await grantsCmd(['import', a, b])).error, undefined)
    assert.equal(
      (await grantsCmd(['import', '--grant', c, '--grant', d])).error,
      undefined
    )
    assert.equal((await grantsCmd(['import', `${e}`])).error, undefined)
    assert.deepEqual(
      saved()
        .grants?.map((g) => g.node)
        .sort(),
      ['group:a', 'group:b', 'group:c', 'group:d', 'group:e']
    )
  })

  test('refuses a mixed-group-key batch all-or-nothing and suggests retrying import', async () => {
    const key = await approved()
    const sessionKey = key.privateKey as Hex
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const foreign = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'f',
    })

    // With no saved Grants yet.
    const emptyBatch = await grantsCmd(['import', a, foreign])
    assert.equal(emptyBatch.error?.code, 'grant_refused')
    assert.equal(emptyBatch.error?.details?.reason, 'wrong-group-key')
    assert.deepEqual(steps(emptyBatch), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.equal(saved().grants, undefined)

    // With an already-saved Grant, comma-separated mixed batch leaves saved Grants untouched.
    assert.equal((await grantsCmd(['import', a])).error, undefined)
    const withSaved = await grantsCmd(['import', `${b},${foreign}`])
    assert.equal(withSaved.error?.code, 'grant_refused')
    assert.equal(withSaved.error?.details?.reason, 'wrong-group-key')
    assert.deepEqual(steps(withSaved), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['group:a']
    )
  })

  test('prompts an interactive human when omitted and ignores ambient FILECOIN_GRANT', async () => {
    const key = await approved()
    const sessionKey = key.privateKey as Hex
    const pasted = await makeGrant({ sessionKey, group: 'photos' })
    const ambient = await makeGrant({ sessionKey, group: 'ambient' })

    const nonInteractive = await grantsCmd(['import'], {
      FILECOIN_GRANT: ambient,
    })
    assert.equal(nonInteractive.error?.code, 'invalid_input')
    assert.equal(saved().grants, undefined)

    prompts.grant = () => Promise.resolve(`  ${pasted}\n`)
    const done = await invoke(cli, ['grants', 'import', '--json'], {
      env: { ...env, FILECOIN_GRANT: ambient },
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['group:photos']
    )

    prompts.grant = () => Promise.resolve(undefined)
    const empty = assertContract(
      await invoke(cli, ['grants', 'import', '--json'], { env, tty: true })
    ) as Result
    assert.equal(empty.error?.code, 'invalid_input')
  })

  test('refuses missing session with auth_required and pending session with login_pending (0 RPCs)', async () => {
    const grant = await makeGrant({ sessionKey: generatePrivateKey() })
    const none = await grantsCmd(['import', grant])
    assert.equal(none.error?.code, 'auth_required')
    assert.deepEqual(steps(none), [
      ['agent', 'filecoin login --network calibration --encrypt'],
    ])

    await login()
    const key = saved()
    const keyGrant = await makeGrant({ sessionKey: key.privateKey as Hex })
    hooks.requests = 0
    const pending = await grantsCmd(['import', keyGrant])
    assert.equal(hooks.requests, 0, 'does not confirm pending session on chain')
    assert.equal(pending.error?.code, 'login_pending')
    assert.deepEqual(steps(pending), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', IMPORT],
    ])
    assert.doesNotMatch(
      pending.next?.[0]?.description ?? '',
      /copy the Grant/,
      'does not ask user to re-copy a Grant the caller already has'
    )
    assert.equal(saved().grants, undefined)
  })

  test('adds a second group Grant, replaces the same node, and keeps the longest-lived Grant', async () => {
    const key = await approved(['--group', 'a'])
    const sessionKey = key.privateKey as Hex
    const longGrant = await makeGrant({
      sessionKey,
      group: 'a',
      expires: NOW + 300 * 86_400,
    })
    const shortGrant = await makeGrant({
      sessionKey,
      group: 'a',
      expires: NOW + 2 * 86_400,
    })
    assert.equal(
      (await grantsCmd(['import', longGrant, shortGrant])).error,
      undefined
    )
    assert.equal(saved().grants?.length, 1)
    assert.equal(saved().grants?.[0]?.text, longGrant)

    // Shorter re-import does not overwrite the longer-lived saved Grant.
    const shorter = await makeGrant({
      sessionKey,
      group: 'a',
      expires: NOW + 86_400,
    })
    assert.equal((await grantsCmd(['import', shorter])).error, undefined)
    assert.equal(saved().grants?.[0]?.text, longGrant)

    // Adding a second group keeps both.
    const b = await makeGrant({ sessionKey, group: 'b' })
    const result = await grantsCmd(['import', b])
    assert.deepEqual(
      result.data?.grants?.map((g) => g.group),
      ['a', 'b']
    )

    // A newer Grant for the same node replaces it.
    const longer = await makeGrant({
      sessionKey,
      group: 'a',
      expires: NOW + 400 * 86_400,
    })
    assert.equal((await grantsCmd(['import', longer])).error, undefined)
    assert.equal(saved().grants?.[0]?.text, longer)
  })

  test('refuses a Grant from another owner, network, or session key', async () => {
    const key = await approved(['--encrypt'])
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
      ['agent', 'filecoin grants request --network calibration'],
    ])
    assert.equal(saved().grants, undefined)
  })

  test('refuses an expired Grant, a format 1 Grant, and a cut paste', async () => {
    const key = await approved(['--encrypt'])
    const sessionKey = key.privateKey as Hex
    await refuses(await makeGrant({ sessionKey, expires: NOW - 60 }), 'expired')
    await refuses(V1_GRANT, 'format-1')
    const grant = await makeGrant({ sessionKey })
    const cut = await refuses(grant.slice(0, 120), 'incomplete')
    assert.deepEqual(steps(cut), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    await refuses('fak1_c2VjcmV0', 'access-key-pasted')
  })

  test('refuses a Grant of another group key than live saved ones, but replaces expired ones', async () => {
    await login(['--scopes', 'addPieces', '--encrypt'])
    const key = saved()
    approve(key.address, ['addPieces'])
    assert.equal((await login(['--check'])).error, undefined)
    const sessionKey = key.privateKey as Hex
    await grantsCmd(['import', await makeGrant({ sessionKey })])
    const liveConflict = await refuses(
      await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY, group: 'x' }),
      'wrong-group-key'
    )
    assert.deepEqual(steps(liveConflict), [
      ['user', undefined],
      ['agent', 'filecoin logout --network calibration'],
      [
        'agent',
        'filecoin login --network calibration --scopes addPieces --encrypt',
      ],
    ])

    // Once all saved Grants are expired, a Grant of a new group key replaces them.
    const session = saved()
    config().set('sessions.calibration', {
      ...session,
      grants: session.grants?.map((g) => ({
        ...g,
        expiresAt: new Date(0).toISOString(),
      })),
    })
    const next = await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY })
    const result = await grantsCmd(['import', next])
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().groupKeyId, OTHER_GROUP_KEY)
    assert.deepEqual(
      saved().grants?.map((g) => g.text),
      [next]
    )
  })

  test('a refused Grant asks again for the pending group with grants request', async () => {
    const key = await approved(['--group', 'photos/2026'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      ownerKey: STRANGER_KEY,
    })
    const result = await refuses(grant, 'wrong-owner')
    assert.deepEqual(steps(result), [
      [
        'agent',
        'filecoin grants request --network calibration --group photos/2026',
      ],
    ])
    assert.equal(
      grantRequestCommand('mainnet', "it's"),
      "filecoin grants request --network mainnet --group 'it'\\''s'"
    )
    assert.equal(
      loginCommand({ network: 'mainnet', node: "group:it's" }),
      "filecoin login --network mainnet --group 'it'\\''s'"
    )
  })

  test('offline import refusal steps to grants request, which returns a Grant-only link offline', async () => {
    await login(['--scopes', 'schedulePieceRemovals'])
    const key = saved()
    approve(key.address, ['schedulePieceRemovals'])
    assert.equal((await login(['--check'])).error, undefined)

    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      chainId: MAINNET,
    })
    hooks.requests = 0
    const result = await refuses(grant, 'wrong-network')
    assert.equal(hooks.requests, 0)
    assert.deepEqual(steps(result), [
      ['agent', 'filecoin grants request --network calibration'],
    ])

    // Running the suggested grants request works offline with a Grant-only link.
    hooks.requests = 0
    const req = await grantsCmd(['request'])
    assert.equal(hooks.requests, 0)
    assert.equal(req.error?.code, 'grant_pending')
    const url = new URL(String(req.error?.details?.url))
    assert.equal(url.searchParams.get('scopes'), null)
    assert.equal(url.searchParams.get('node'), 'groupKey')
  })

  test('rejects FILECOIN_SESSION_KEY before prompting', async () => {
    prompts.grant = () => Promise.reject(new Error('should not prompt'))
    const done = await invoke(cli, ['grants', 'import', '--json'], {
      env: { ...env, FILECOIN_SESSION_KEY: generatePrivateKey() },
      tty: true,
    })
    const res = assertContract(done) as Result
    assert.equal(res.error?.code, 'invalid_input')
  })

  test('concurrent Grant imports keep every Grant', async () => {
    const key = await approved(['--encrypt'])
    const sessionKey = key.privateKey as Hex
    const groups = ['a', 'b', 'c', 'd', 'e', 'f']
    const grants = await Promise.all(
      groups.map((group) => makeGrant({ sessionKey, group }))
    )
    const results = await Promise.all(
      grants.map((grant) => grantsCmd(['import', grant]))
    )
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
})

describe('filecoin grants ls', () => {
  test('throws auth_required without a session and login_pending while pending', async () => {
    const none = await grantsCmd(['ls'])
    assert.equal(none.error?.code, 'auth_required')

    await login(['--encrypt'])
    const pending = await grantsCmd(['ls'])
    assert.equal(pending.error?.code, 'login_pending')
  })

  test('lists saved Grants and pendingRequest offline (0 RPCs)', async () => {
    const key = await approved()
    hooks.requests = 0
    const empty = await grantsCmd(['ls'])
    assert.equal(hooks.requests, 0)
    assert.equal(empty.error, undefined)
    assert.deepEqual(empty.data, {
      network: 'calibration',
      sessionAddress: key.address.toLowerCase(),
      rootAddress: OWNER.toLowerCase(),
      grants: [],
    })

    assert.equal(
      (await grantsCmd(['request', '--group', 'docs'])).error?.code,
      'grant_pending'
    )
    hooks.requests = 0
    const withPending = await grantsCmd(['ls'])
    assert.equal(hooks.requests, 0)
    assert.equal(withPending.data?.pendingRequest?.group, 'docs')
    const pendingUrl = new URL(withPending.data?.pendingRequest?.url ?? '')
    assert.equal(pendingUrl.searchParams.get('node'), 'group:docs')

    const photos = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
    })
    assert.equal((await grantsCmd(['import', photos])).error, undefined)
    hooks.requests = 0
    const listed = await grantsCmd(['ls'])
    assert.equal(hooks.requests, 0)
    assert.equal(listed.data?.source, 'config')
    assert.equal(listed.data?.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      listed.data?.grants?.map((g) => [g.group, g.state]),
      [['photos', 'valid']]
    )
    assert.equal(listed.data?.pendingRequest?.group, 'docs')
  })

  test('accepts --grant (repeatable/comma-separated) and FILECOIN_GRANT with source input and no pendingRequest', async () => {
    const key = await approved(['--group', 'docs'])
    const sessionKey = key.privateKey as Hex
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const bad = await makeGrant({ sessionKey, chainId: MAINNET })

    hooks.requests = 0
    const viaFlags = await grantsCmd(['ls', '--grant', a, '--grant', b])
    assert.equal(hooks.requests, 0)
    assert.equal(viaFlags.data?.source, 'input')
    assert.equal(viaFlags.data?.groupKeyId, GROUP_KEY)
    assert.equal(viaFlags.data?.pendingRequest, undefined)
    assert.deepEqual(
      viaFlags.data?.grants?.map((g) => [g.group, g.state]),
      [
        ['a', 'valid'],
        ['b', 'valid'],
      ]
    )

    const viaEnv = await grantsCmd(['ls'], {
      FILECOIN_GRANT: `${a},${bad}`,
    })
    assert.equal(viaEnv.data?.source, 'input')
    assert.deepEqual(
      viaEnv.data?.grants?.map((g) => [g.state, g.reason]),
      [
        ['valid', undefined],
        ['refused', 'wrong-network'],
      ]
    )
  })

  test('human output formats empty, Grants, refused Grants, and pendingRequest, escaping unsafe characters', () => {
    const lsHuman = grantsLs.human as (data: unknown) => string
    assert.equal(
      lsHuman({
        network: 'calibration',
        address: '0x1',
        rootAddress: OWNER,
        grants: [],
      }),
      'No Grants on calibration.'
    )

    const evil = 'photos\n\x1b[31mFAKE\u202e'
    const lsText = lsHuman({
      network: 'calibration',
      address: '0x1',
      rootAddress: OWNER,
      source: 'config',
      groupKeyId: GROUP_KEY,
      grants: [
        { state: 'valid', expiresAt: '2027-01-01T00:00:00.000Z' },
        {
          group: 'photos',
          state: 'expired',
          expiresAt: '2026-01-01T00:00:00.000Z',
        },
        { group: evil, state: 'refused', reason: 'wrong-session-key' },
      ],
      pendingRequest: {
        group: evil,
        url: 'https://pay.filecoin.cloud/console/setup',
      },
    })
    assert.match(lsText, /grants \(config\) on calibration/)
    assert.match(lsText, /^ {2}group key: valid until 2027/m)
    assert.match(lsText, /^ {2}group photos: expired until 2026/m)
    assert.ok(!lsText.includes('\x1b'), 'no raw ANSI escape in grants ls')
    assert.ok(!lsText.includes('\u202e'), 'no raw bidi override in grants ls')
    assert.match(lsText, /photos\\n\\x1b\[31mFAKE\\u202e/)
    assert.match(
      lsText,
      /^ {2}issue at: https:\/\/pay\.filecoin\.cloud\/console\/setup$/m
    )

    const statusHuman = status.human as (data: unknown) => string
    const statusText = statusHuman({
      network: 'calibration',
      session: {
        state: 'active',
        encryption: {
          source: 'input',
          grants: [
            { state: 'refused', reason: 'not-a-grant' },
            { group: evil, state: 'refused', reason: 'wrong-session-key' },
            { state: 'valid', expiresAt: '2027-01-01T00:00:00.000Z' },
          ],
        },
      },
    })
    assert.match(statusText, /^grants \(input\):$/m)
    assert.match(statusText, /^ {2}grant: refused \(not-a-grant\)$/m)
    assert.match(statusText, /^ {2}group key: valid until 2027/m)
    assert.ok(!statusText.includes('\x1b'), 'no raw ANSI escape in status')
    assert.match(statusText, /photos\\n\\x1b\[31mFAKE\\u202e/)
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

  test('widestNode picks the widest live Grant for a new key', () => {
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

  /** An app for a session key from the environment and `--grant` / `FILECOIN_GRANT`. */
  async function envApp(sessionKey: Hex, grant: readonly string[]) {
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

  test('--grant / FILECOIN_GRANT takes comma-separated or repeated Grants of one group key', async () => {
    const sessionKey = generatePrivateKey()
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const commaApp = await envApp(sessionKey, [`${a},\n ${b}`])
    assert.deepEqual(await resolveGrants(commaApp, credentials(sessionKey)), {
      source: 'input',
      groupKeyId: GROUP_KEY,
      grants: [a, b],
    })
    const arrayApp = await envApp(sessionKey, [a, b])
    assert.deepEqual(await resolveGrants(arrayApp, credentials(sessionKey)), {
      source: 'input',
      groupKeyId: GROUP_KEY,
      grants: [a, b],
    })
  })

  test('--grant / FILECOIN_GRANT skips a Grant that fails while another opens', async () => {
    const sessionKey = generatePrivateKey()
    const good = await makeGrant({ sessionKey })
    const expired = await makeGrant({ sessionKey, expires: NOW - 60 })
    const app = await envApp(sessionKey, [`${expired},${good}`])
    const held = await resolveGrants(app, credentials(sessionKey))
    assert.deepEqual(held?.grants, [good])

    const described = await describeGrants(app, credentials(sessionKey))
    assert.equal(described?.source, 'input')
    assert.equal(described?.groupKeyId, GROUP_KEY)
    assert.deepEqual(
      described?.grants.map((g) => g.state),
      ['expired', 'valid']
    )
  })

  test('--grant / FILECOIN_GRANT refuses Grants of two group keys, or none that opens', async () => {
    const sessionKey = generatePrivateKey()
    const mixed = await envApp(sessionKey, [
      [
        await makeGrant({ sessionKey }),
        await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY }),
      ].join(','),
    ])
    await assert.rejects(resolveGrants(mixed, credentials(sessionKey)), (e) => {
      assert.ok(isCliError(e))
      assert.equal(e.code, 'grant_refused')
      assert.deepEqual(e.details, { reason: 'wrong-group-key' })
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

    const stranger = await envApp(sessionKey, [
      await makeGrant({ sessionKey, ownerKey: STRANGER_KEY }),
    ])
    await assert.rejects(
      resolveGrants(stranger, credentials(sessionKey)),
      (e) => isCliError(e) && e.code === 'grant_refused'
    )
    const described = await describeGrants(stranger, credentials(sessionKey))
    assert.deepEqual(described?.grants, [
      {
        expiresAt: described?.grants[0]?.expiresAt,
        state: 'refused',
        reason: 'wrong-owner',
      },
    ])
  })

  test('explicit empty --grant or grant: [] is rejected with invalid_input instead of falling back to config', async () => {
    const key = await approved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)

    for (const empty of ['', '   ', ',']) {
      const lsRes = await grantsCmd(['ls', '--grant', empty])
      assert.equal(lsRes.error?.code, 'invalid_input', JSON.stringify(empty))
      const importRes = await grantsCmd(['import', '--grant', empty])
      assert.equal(
        importRes.error?.code,
        'invalid_input',
        JSON.stringify(empty)
      )
    }

    const inputRes = assertContract(
      await invoke(cli, ['grants', 'ls', '--input', '-', '--json'], {
        env,
        stdin: JSON.stringify({ grant: [] }),
      })
    ) as Result
    assert.equal(inputRes.error?.code, 'invalid_input')

    const app = createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
      grant: [],
    })
    await assert.rejects(
      resolveGrants(app, {
        privateKey: key.privateKey as Hex,
        rootAddress: OWNER,
        source: 'config',
      }),
      (e) => isCliError(e) && e.code === 'invalid_input'
    )
  })

  test('a saved session reports its saved Grants', async () => {
    const key = await approved(['--encrypt'])
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    await grantsCmd(['import', grant])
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
    const described = await describeGrants(app, creds)
    assert.equal(described?.grants[0]?.state, 'valid')
    assert.equal(described?.grants[0]?.group, undefined)
    // A session key from the environment never uses the saved Grants.
    assert.equal(
      await resolveGrants(app, { ...creds, source: 'env' }),
      undefined
    )
  })
})
