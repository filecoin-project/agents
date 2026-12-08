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
  encryptCommand,
  grantRequestCommand,
  holdsGrant,
  resolveGrants,
  widestNode,
} from '../src/auth/grants.ts'
import { prompts } from '../src/auth/prompt.ts'
import { DEFAULT_SCOPES } from '../src/auth/scopes.ts'
import { saveGrants } from '../src/auth/session-flow.ts'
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

/** The steps of a result, as `[by, command]` pairs. */
const steps = (result: Result) =>
  result.next?.map((step) => [step.by, step.command])

const CHECK = 'filecoin login --network calibration --check'
const IMPORT = 'filecoin grants import --network calibration <fgr1_…>'

/** Start a login that asks for a Grant, approve and confirm it, and return its key. */
async function approvedAsking(args = ['--encrypt']): Promise<StoredSession> {
  const first = await login(args)
  assert.equal(first.error?.code, 'login_pending')
  const key = saved()
  approve(key.address, DEFAULT_SCOPES)
  assert.equal((await login(['--check'])).error, undefined)
  return saved()
}

/** Start a plain login, approve and confirm it, and return its key. */
async function approvedPlain(args: string[] = []): Promise<StoredSession> {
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

  test('rejects --grant as an unknown flag and ignores ambient FILECOIN_GRANT', async () => {
    const unknown = await login(['--grant', 'fgr1_x'])
    assert.equal(unknown.error?.code, 'invalid_input')

    const key = await approvedPlain()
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

  test('login --encrypt on an approved key without the Grant points to filecoin grants request', async () => {
    const key = await approvedPlain()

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
    const key = await approvedAsking()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)

    const again = await login(['--group', 'photos'])
    assert.equal(again.error, undefined, String(again.error?.message))
    assert.equal(again.data?.encryption?.groupKeyId, GROUP_KEY)
  })

  test('bare login on an approved key ignores a pending grantRequest', async () => {
    await approvedAsking(['--group', 'photos'])
    assert.equal(saved().grantRequest?.node, 'group:photos')
    const res = await login()
    assert.equal(res.error, undefined, String(res.error?.message))
    assert.equal(saved().grantRequest?.node, 'group:photos')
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

  test('a non-interactive login --encrypt whose key was approved on chain returns grant_pending', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const res = await login(['--encrypt'])
    assert.equal(res.error?.code, 'grant_pending')
    assert.equal(saved().rootAddress, OWNER)
    assert.deepEqual(steps(res), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
  })
})

describe('filecoin grants request', () => {
  test('requests a Grant for an approved key and returns grant_pending for agents', async () => {
    const key = await approvedPlain()
    hooks.calls = 0
    const result = await grantsCmd(['request'])
    assert.equal(hooks.calls, 1, 'one on-chain scope check')
    assert.equal(result.error?.code, 'grant_pending')
    assert.match(result.error?.message ?? '', /waiting for a group key Grant/)
    const url = new URL(String(result.error?.details?.url))
    assert.equal(url.pathname, '/console/setup')
    assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
    assert.equal(url.searchParams.get('node'), 'groupKey')
    assert.equal(url.searchParams.get('maxdepth'), '0')
    assert.deepEqual(steps(result), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.equal(saved().grantRequest?.node, 'groupKey')
  })

  test('always generates a console link even when a live Grant already covers the target', async () => {
    const key = await approvedPlain()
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
    const key = await approvedPlain()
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

  test('when renewing a live Grant, pasting an unrelated group stays grant_pending', async () => {
    const key = await approvedPlain()
    const rootGrant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', rootGrant])).error, undefined)
    const docsGrant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    prompts.grant = () => Promise.resolve(docsGrant)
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

  test('missing session points to login --encrypt/--group, pending session points to login --check with 0 RPCs', async () => {
    const noKey = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(noKey.error?.code, 'auth_required')
    assert.deepEqual(steps(noKey), [
      ['agent', 'filecoin login --network calibration --group photos'],
    ])

    await login(['--encrypt'])
    hooks.requests = 0
    const pending = await grantsCmd(['request'])
    assert.equal(hooks.requests, 0, 'never polls chain on a pending session')
    assert.equal(pending.error?.code, 'login_pending')
    assert.deepEqual(steps(pending), [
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
    for (const group of ['a//b', '/a', 'a/ b']) {
      const bad = await grantsCmd(['request', '--group', group])
      assert.equal(bad.error?.code, 'invalid_input', group)
    }
  })

  test('checks on-chain scopes and points expired, partial, or non-addPieces keys to login --fresh', async () => {
    // Key without addPieces -> permission_denied with --fresh adding addPieces
    await login(['--scopes', 'createDataSet'])
    approve(saved().address, ['createDataSet'])
    assert.equal((await login(['--check'])).error, undefined)
    const noAdd = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(noAdd.error?.code, 'permission_denied')
    assert.deepEqual(noAdd.error?.details, { missing: ['addPieces'] })
    assert.equal(
      steps(noAdd)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --scopes createDataSet --scopes addPieces --group photos'
    )

    // Key whose scopes all expired -> session_expired with --fresh
    const key = await approvedPlain([
      '--fresh',
      '--scopes',
      'createDataSet',
      '--scopes',
      'addPieces',
      '--scopes',
      'schedulePieceRemovals',
    ])
    approve(key.address, DEFAULT_SCOPES, 0n)
    const expired = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(expired.error?.code, 'session_expired')
    assert.equal(
      steps(expired)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --group photos'
    )

    // Partially approved key -> permission_denied with --fresh
    approve(key.address, ['addPieces'])
    const partial = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(partial.error?.code, 'permission_denied')
    assert.equal(
      steps(partial)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --group photos'
    )
  })
})

describe('filecoin grants import', () => {
  test('imports a Grant by positional or --grant offline (0 RPCs) and clears grantRequest', async () => {
    const key = await approvedAsking()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    hooks.requests = 0
    const result = await grantsCmd(['import', grant])
    assert.equal(hooks.requests, 0, 'grants import makes no chain RPC')
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(result.data?.address, key.address)
    assert.equal(result.data?.rootAddress, OWNER)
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

    // Named --grant flag works too.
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

  test('imports multiple Grants via positionals, repeated --grant, or comma-separated, all-or-nothing', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const a = await makeGrant({ sessionKey, group: 'a' })
    const b = await makeGrant({ sessionKey, group: 'b' })
    const c = await makeGrant({ sessionKey, group: 'c' })
    const d = await makeGrant({ sessionKey, group: 'd' })

    const multiPos = await grantsCmd(['import', a, b])
    assert.equal(multiPos.error, undefined, String(multiPos.error?.message))
    const multiFlag = await grantsCmd(['import', '--grant', c, '--grant', d])
    assert.equal(multiFlag.error, undefined, String(multiFlag.error?.message))
    assert.deepEqual(
      saved()
        .grants?.map((g) => g.node)
        .sort(),
      ['group:a', 'group:b', 'group:c', 'group:d']
    )

    // Comma-separated works too, and a bad Grant in the batch saves nothing.
    const e = await makeGrant({ sessionKey, group: 'e' })
    const foreign = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'f',
    })
    const failed = await grantsCmd(['import', `${e},${foreign}`])
    assert.equal(failed.error?.code, 'grant_refused')
    assert.equal(failed.error?.details?.reason, 'wrong-group-key')
    assert.ok(
      !saved().grants?.some((g) => g.node === 'group:e'),
      'nothing saved when any Grant in the batch is refused'
    )
  })

  test('refuses two Grants of different group keys before saving anything', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const g1 = await makeGrant({ sessionKey, group: 'a' })
    const g2 = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'b',
    })
    const res = await grantsCmd(['import', g1, g2])
    assert.equal(res.error?.code, 'grant_refused')
    assert.equal(res.error?.details?.reason, 'wrong-group-key')
    assert.equal(saved().grants, undefined)
  })

  test('prompts an interactive human when omitted and ignores ambient FILECOIN_GRANT', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const pasted = await makeGrant({ sessionKey, group: 'photos' })
    const ambient = await makeGrant({ sessionKey, group: 'ambient' })

    // Non-interactive without argument fails even when FILECOIN_GRANT is set.
    const nonInteractive = await grantsCmd(['import'], {
      FILECOIN_GRANT: ambient,
    })
    assert.equal(nonInteractive.error?.code, 'invalid_input')
    assert.equal(saved().grants, undefined)

    // Interactive human prompts and imports the pasted Grant, not FILECOIN_GRANT.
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

    // Empty/EOF prompt is invalid_input.
    prompts.grant = () => Promise.resolve(undefined)
    const empty = assertContract(
      await invoke(cli, ['grants', 'import', '--json'], { env, tty: true })
    ) as Result
    assert.equal(empty.error?.code, 'invalid_input')
  })

  test('refuses a pending session with login_pending (0 RPCs) and missing session with auth_required', async () => {
    const grant = await makeGrant({ sessionKey: generatePrivateKey() })
    const none = await grantsCmd(['import', grant])
    assert.equal(none.error?.code, 'auth_required')
    assert.deepEqual(steps(none), [
      ['agent', 'filecoin login --network calibration --encrypt'],
    ])

    await login(['--encrypt'])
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
    assert.equal(saved().grants, undefined)
  })

  test('adds a second group Grant and replaces a Grant of the same node', async () => {
    const key = await approvedAsking(['--group', 'a'])
    const sessionKey = key.privateKey as Hex
    assert.equal(
      (await grantsCmd(['import', await makeGrant({ sessionKey, group: 'a' })]))
        .error,
      undefined
    )

    const more = await grantsCmd(['request', '--group', 'b'])
    assert.equal(more.error?.code, 'grant_pending')
    assert.equal(saved().grantRequest?.node, 'group:b')
    const result = await grantsCmd([
      'import',
      await makeGrant({ sessionKey, group: 'b' }),
    ])
    assert.deepEqual(
      result.data?.grants?.map((g) => g.group),
      ['a', 'b']
    )
    assert.equal(saved().address, key.address)
    assert.equal(saved().grantRequest, undefined)

    // A new Grant of a group replaces the saved one.
    await grantsCmd(['import', await makeGrant({ sessionKey, group: 'a' })])
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['group:b', 'group:a']
    )
  })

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
      ['agent', 'filecoin grants request --network calibration'],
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
    await refuses('fak1_c2VjcmV0', 'access-key-pasted')
  })

  test('refuses a Grant of another group key than the saved ones', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await grantsCmd(['import', await makeGrant({ sessionKey })])
    await refuses(
      await makeGrant({ sessionKey, groupKey: OTHER_GROUP_KEY, group: 'x' }),
      'wrong-group-key'
    )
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
    const key = await approvedPlain()
    hooks.requests = 0
    const empty = await grantsCmd(['ls'])
    assert.equal(hooks.requests, 0)
    assert.equal(empty.error, undefined)
    assert.deepEqual(empty.data, {
      network: 'calibration',
      address: key.address,
      rootAddress: OWNER,
      grants: [],
    })

    // Add a pending request without saved Grants.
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

    // Import a Grant for another group -> both saved Grant and pendingRequest show.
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
    const key = await approvedAsking(['--group', 'docs'])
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

  test('human output formats empty, Grants, and pendingRequest', () => {
    const human = grantsLs.human as (data: unknown) => string
    assert.equal(
      human({
        network: 'calibration',
        address: '0x1',
        rootAddress: OWNER,
        grants: [],
      }),
      'No Grants on calibration.'
    )
    const text = human({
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
      ],
      pendingRequest: {
        group: 'docs',
        url: 'https://pay.filecoin.cloud/console/setup',
      },
    })
    assert.match(text, /grants \(config\) on calibration/)
    assert.match(text, /^ {2}group key: valid until 2027/m)
    assert.match(text, /^ {2}group photos: expired until 2026/m)
    assert.match(text, /^pending request: group docs$/m)
    assert.match(
      text,
      /^ {2}issue at: https:\/\/pay\.filecoin\.cloud\/console\/setup$/m
    )
  })
})

describe('review round 1', () => {
  test('a pasted Grant answers a request it narrows', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos/2026',
    })
    const result = await grantsCmd(['import', grant])
    assert.equal(result.error, undefined, String(result.error?.message))
    assert.equal(saved().grantRequest, undefined)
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
      ['agent', CHECK],
    ])
  })

  test('a partial approval is permission_denied before any Grant', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, ['createDataSet'])
    const result = await login()
    assert.equal(result.error?.code, 'permission_denied')

    const req = await grantsCmd(['request'])
    assert.equal(req.error?.code, 'permission_denied')
  })

  test('--check confirms an approved key that waits for a Grant, every time', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    const first = await login(['--check'])
    const second = await login(['--check'])
    assert.equal(first.error, undefined, String(first.error?.message))
    assert.equal(second.error, undefined, String(second.error?.message))
    // The request stays for grants import / grants ls, while bare login succeeds.
    assert.equal(saved().grantRequest?.node, 'groupKey')
    assert.equal((await login()).error, undefined)
  })

  test('a refused Grant asks again for the same group, quoted, with grants request', async () => {
    const key = await approvedAsking(['--group', 'my photos/2026'])
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      ownerKey: STRANGER_KEY,
    })
    const result = await grantsCmd(['import', grant])
    assert.equal(result.error?.code, 'grant_refused')
    assert.deepEqual(steps(result), [
      [
        'agent',
        "filecoin grants request --network calibration --group 'my photos/2026'",
      ],
    ])
    assert.equal(
      grantRequestCommand('mainnet', "it's"),
      "filecoin grants request --network mainnet --group 'it'\\''s'"
    )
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
    const result = await grantsCmd(['import', grant])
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

  test('a prompt closed without an answer returns grant_pending', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    prompts.grant = () => Promise.resolve(undefined)
    const done = await invoke(cli, ['login', '--no-open', '--json'], {
      env,
      tty: true,
    })
    const result = assertContract(done) as Result
    assert.equal(result.error?.code, 'grant_pending')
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
    await grantsCmd(['import', await makeGrant({ sessionKey, group: 'a' })])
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

  test('a live Grant of another group key asks the user before --fresh', async () => {
    const key = await approvedAsking()
    const sessionKey = key.privateKey as Hex
    await grantsCmd(['import', await makeGrant({ sessionKey })])
    const other = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'x',
    })
    const result = await grantsCmd(['import', other])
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

  test('a pasted Grant for another group is saved, and login stays grant_pending', async () => {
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
    // grants import imports any group.
    const other = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'music',
    })
    assert.equal((await grantsCmd(['import', other])).error, undefined)
  })

  test('a refused renewal keeps the group of the Grant it renews', async () => {
    const key = await approvedAsking(['--group', 'photos'])
    const sessionKey = key.privateKey as Hex
    await grantsCmd([
      'import',
      await makeGrant({ sessionKey, group: 'photos' }),
    ])
    assert.equal(saved().grantRequest, undefined)
    const expired = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW - 60,
    })
    const result = await grantsCmd(['import', expired])
    assert.equal(result.error?.details?.reason, 'expired')
    assert.deepEqual(steps(result), [
      ['agent', 'filecoin grants request --network calibration --group photos'],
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

  test('FILECOIN_GRANT / --grant treats a bad-expires Grant the same in status and use', async () => {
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
      grant: [`${far},${other}`],
    })
    const described = await describeGrants(both, creds)
    assert.equal(described?.groupKeyId, OTHER_GROUP_KEY)
    assert.deepEqual(
      described?.grants.map((g) => [g.state, g.reason]),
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
      grant: [far],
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
          source: 'input',
          grants: [
            { state: 'refused', reason: 'not-a-grant' },
            { state: 'valid', expiresAt: '2027-01-01T00:00:00.000Z' },
          ],
        },
      },
    })
    assert.match(text, /^grants \(input\):$/m)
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
    let imported: Result | undefined
    // The import runs while --check waits for its scope read.
    hooks.beforeCall = async () => {
      imported = await grantsCmd(['import', grant])
    }
    const checked = await login(['--check'])
    assert.equal(checked.error, undefined, String(checked.error?.message))
    assert.equal(imported?.error, undefined, String(imported?.error?.message))
    assert.equal(saved().grants?.[0]?.node, 'group:photos')
    assert.equal(saved().grantRequest, undefined)
  })

  test('a paste answers the request its prompt showed', async () => {
    const key = await approvedPlain()
    const docs = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'docs',
    })
    prompts.grant = async () => {
      // Another process requests docs while this prompt waits for photos.
      await grantsCmd(['request', '--group', 'docs'])
      return docs
    }
    const done = await invoke(
      cli,
      ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
      { env, tty: true }
    )
    const result = assertContract(done) as Result
    assert.equal(result.error?.code, 'grant_pending')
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
      // Another process confirms the key and imports the Grant meanwhile.
      await login(['--check'])
      await grantsCmd(['import', grant])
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

  test('a refusal for a key whose saved scopes lack addPieces steps to grants request, which checks on-chain scopes', async () => {
    await login(['--scopes', 'schedulePieceRemovals'])
    const key = saved()
    approve(key.address, ['schedulePieceRemovals'])
    assert.equal((await login(['--check'])).error, undefined)
    const grant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      chainId: MAINNET,
    })
    const result = await grantsCmd(['import', grant])
    assert.equal(result.error?.details?.reason, 'wrong-network')
    assert.deepEqual(steps(result), [
      ['agent', 'filecoin grants request --network calibration'],
    ])
    // Running the suggested grants request checks on-chain scopes and offers
    // login --fresh with addPieces because addPieces is missing on chain.
    const req = await grantsCmd(['request'])
    assert.equal(req.error?.code, 'permission_denied')
    assert.deepEqual(steps(req), [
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
      // filecoin grants can't replace supplied Grants, so the user does.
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
    const none = await envApp(sessionKey, [','])
    assert.deepEqual(
      (await describeGrants(none, credentials(sessionKey)))?.grants,
      [{ state: 'refused', reason: 'no-grant' }]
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

  test('a saved session reports its saved Grants', async () => {
    const key = await approvedAsking()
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

describe('Grant edge cases and recovery paths', () => {
  test('grants request accepts a key that holds addPieces on chain even if saved scopes omitted it', async () => {
    await login(['--scopes', 'createDataSet'])
    const key = saved()
    approve(key.address, ['createDataSet', 'addPieces'])
    assert.equal((await login(['--check'])).error, undefined)

    const res = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(res.error?.code, 'grant_pending', String(res.error?.message))
    const url = new URL(String(res.error?.details?.url))
    assert.ok(
      url.searchParams.get('scopes')?.split(',').includes('addPieces'),
      `expected addPieces in link scopes: ${url.searchParams.get('scopes')}`
    )
    assert.equal(url.searchParams.get('node'), 'group:photos')

    const listed = await grantsCmd(['ls'])
    const listedUrl = new URL(listed.data?.pendingRequest?.url ?? '')
    assert.ok(
      listedUrl.searchParams.get('scopes')?.split(',').includes('addPieces'),
      'grants ls preserves addPieces in pendingRequest.url'
    )
    assert.deepEqual(saved().scopes, ['createDataSet'])
    // Revoking only addPieces later must not break login --check for the
    // originally requested createDataSet scope.
    approve(key.address, ['addPieces'], 0n)
    const checked = await login(['--check'])
    assert.equal(checked.error, undefined, String(checked.error?.message))
    assert.deepEqual(checked.data?.scopes, ['createDataSet'])
  })

  test('saveGrants checks AbortSignal before writing config.json', async () => {
    const key = await approvedPlain()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const app = createApp({
      config: config(),
      dir: await tempDir(),
      rpcUrl: env.FILECOIN_RPC_URL,
    })
    const ac = new AbortController()
    ac.abort(new Error('interrupted'))
    await assert.rejects(
      saveGrants(app, {
        approved: { ...key, rootAddress: OWNER },
        texts: [grant],
        signal: ac.signal,
      } as Parameters<typeof saveGrants>[1]),
      /interrupted/
    )
    assert.equal(saved().grants, undefined, 'aborted import must not save')
  })

  test('human output escapes control and bidi characters in Grant group names', () => {
    const evil = 'photos\n\x1b[31mFAKE\u202e'
    const lsHuman = grantsLs.human as (data: unknown) => string
    const lsOut = lsHuman({
      network: 'calibration',
      address: '0x1',
      rootAddress: OWNER,
      source: 'input',
      grants: [{ group: evil, state: 'refused', reason: 'wrong-session-key' }],
      pendingRequest: {
        group: evil,
        url: 'https://pay.filecoin.cloud/console/setup',
      },
    })
    assert.ok(
      !lsOut.includes('\x1b'),
      'no raw ANSI escape in grants ls human output'
    )
    assert.ok(
      !lsOut.includes('\u202e'),
      'no raw bidi override in grants ls human output'
    )
    assert.match(lsOut, /photos\\n\\x1b\[31mFAKE\\u202e/)

    const statusHuman = status.human as (data: unknown) => string
    const statusOut = statusHuman({
      network: 'calibration',
      session: {
        state: 'active',
        encryption: {
          source: 'input',
          grants: [
            { group: evil, state: 'refused', reason: 'wrong-session-key' },
          ],
        },
      },
    })
    assert.ok(
      !statusOut.includes('\x1b'),
      'no raw ANSI escape in status human output'
    )
    assert.match(statusOut, /photos\\n\\x1b\[31mFAKE\\u202e/)
  })

  test('withGrants keeps the longest-lived Grant for a node in batches and re-imports', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const longGrant = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 300 * 86_400,
    })
    const shortGrant = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 2 * 86_400,
    })
    const batch = await grantsCmd(['import', longGrant, shortGrant])
    assert.equal(batch.error, undefined, String(batch.error?.message))
    assert.equal(saved().grants?.length, 1)
    assert.equal(
      saved().grants?.[0]?.text,
      longGrant,
      'batch keeps longer expiry'
    )

    const shorter = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 86_400,
    })
    assert.equal((await grantsCmd(['import', shorter])).error, undefined)
    assert.equal(
      saved().grants?.[0]?.text,
      longGrant,
      'shorter re-import does not overwrite'
    )
  })

  test('grants import on a pending key (with or without grantRequest) always steps to approve, login --check, then grants import', async () => {
    await login()
    const key = saved()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    const res = await grantsCmd(['import', grant])
    assert.equal(res.error?.code, 'login_pending')
    assert.deepEqual(steps(res), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', IMPORT],
    ])
    assert.doesNotMatch(
      res.next?.[0]?.description ?? '',
      /copy the Grant/,
      'does not ask user to re-copy a Grant the caller already has'
    )
  })

  test('explicit empty --grant reports no-grant instead of falling back to saved Grants', async () => {
    const key = await approvedPlain()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)

    for (const empty of ['', '   ']) {
      const res = await grantsCmd(['ls', '--grant', empty])
      assert.equal(res.error, undefined)
      assert.equal(res.data?.source, 'input', `empty=${JSON.stringify(empty)}`)
      assert.deepEqual(res.data?.grants, [
        { state: 'refused', reason: 'no-grant' },
      ])
    }
  })
  test('grants request permission_denied recovery includes addPieces when saved scopes lacked it', async () => {
    await login(['--scopes', 'createDataSet'])
    const key = saved()
    approve(key.address, ['createDataSet'])
    assert.equal((await login(['--check'])).error, undefined)
    // Owner revokes createDataSet and grants addPieces on chain.
    approve(key.address, ['createDataSet'], 0n)
    approve(key.address, ['addPieces'])

    const res = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(res.error?.code, 'permission_denied')
    assert.equal(
      steps(res)?.at(-1)?.[1],
      'filecoin login --network calibration --fresh --scopes createDataSet --scopes addPieces --group photos'
    )
  })

  test('mixed-group-key batch import with no saved Grants tells user to retry, not login --fresh', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const g1 = await makeGrant({ sessionKey, group: 'a' })
    const g2 = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
      group: 'b',
    })
    const res = await grantsCmd(['import', g1, g2])
    assert.equal(res.error?.code, 'grant_refused')
    assert.equal(res.error?.details?.reason, 'wrong-group-key')
    assert.deepEqual(steps(res), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.equal(saved().grants, undefined)
  })

  test('mismatched interactive paste escapes control and bidi characters in grant_pending message', async () => {
    const key = await approvedPlain()
    const evilGroup = 'docs\n\x1b[31mFAKE\u202e'
    const evilGrant = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: evilGroup,
    })
    prompts.grant = () => Promise.resolve(evilGrant)
    const done = await invoke(
      cli,
      ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
      { env, tty: true }
    )
    const res = assertContract(done) as Result
    assert.equal(res.error?.code, 'grant_pending')
    assert.ok(
      !res.error?.message.includes('\x1b'),
      'no raw ESC in error message'
    )
    assert.ok(
      !res.error?.message.includes('\u202e'),
      'no raw bidi in error message'
    )
    assert.match(res.error?.message ?? '', /docs\\n\\x1b\[31mFAKE\\u202e/)
  })

  test('flag-shaped group names use --group=<value> in generated next commands', async () => {
    await approvedPlain()
    const res = await login(['--group=--help'])
    assert.equal(res.error?.code, 'session_conflict')
    assert.deepEqual(steps(res), [
      ['agent', 'filecoin grants request --network calibration --group=--help'],
    ])
    assert.equal(
      encryptCommand('mainnet', '--help'),
      'filecoin login --network mainnet --group=--help'
    )
    assert.equal(
      grantRequestCommand('mainnet', '-h'),
      'filecoin grants request --network mainnet --group=-h'
    )
  })

  test('login --encrypt is idempotent when the key is approved and still waiting on the same Grant', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    const first = await login(['--encrypt'])
    const second = await login(['--encrypt'])
    assert.equal(first.error?.code, 'grant_pending')
    assert.equal(second.error?.code, 'grant_pending')
    assert.equal(first.error?.details?.url, second.error?.details?.url)
  })

  test('grants request on a pending key without grantRequest preserves the Grant request in next steps', async () => {
    await login()
    const res = await grantsCmd(['request', '--group', 'photos'])
    assert.equal(res.error?.code, 'login_pending')
    assert.deepEqual(steps(res), [
      ['user', undefined],
      ['agent', CHECK],
      ['agent', 'filecoin grants request --network calibration --group photos'],
    ])
  })
  test('re-pasting an already-saved or shorter-lived Grant keeps grantRequest pending', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const oldGrant = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 10 * 86_400,
    })
    assert.equal((await grantsCmd(['import', oldGrant])).error, undefined)

    // Interactive grants request: pasting the already-saved Grant stays grant_pending.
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

    // Offline grants import of the already-saved Grant also keeps grantRequest pending.
    const reimport = await grantsCmd(['import', oldGrant])
    assert.equal(reimport.error, undefined)
    assert.equal(saved().grantRequest?.node, 'group:photos')

    // Offline grants import of a shorter-lived Grant also keeps grantRequest pending.
    const shorter = await makeGrant({
      sessionKey,
      group: 'photos',
      expires: NOW + 5 * 86_400,
    })
    const shorterImport = await grantsCmd(['import', shorter])
    assert.equal(shorterImport.error, undefined)
    assert.equal(saved().grantRequest?.node, 'group:photos')

    // A newly issued Grant (even with the same expiry) clears grantRequest.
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

  test('explicit empty JSON grant array via --input reports no-grant instead of falling back to config', async () => {
    const key = await approvedPlain()
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    assert.equal((await grantsCmd(['import', grant])).error, undefined)
    const done = await invoke(cli, ['grants', 'ls', '--input', '-', '--json'], {
      env,
      stdin: JSON.stringify({ grant: [] }),
    })
    const res = assertContract(done) as Result
    assert.equal(res.error, undefined)
    assert.equal(res.data?.source, 'input')
    assert.deepEqual(res.data?.grants, [
      { state: 'refused', reason: 'no-grant' },
    ])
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
      (e) => {
        assert.ok(isCliError(e))
        assert.equal(e.code, 'grant_refused')
        assert.deepEqual(e.details, { reason: 'no-grant' })
        return true
      }
    )
  })

  test('interactive human re-running login --encrypt after closing prompt sees the prompt again', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)

    // First run: close prompt with Ctrl+D -> saves approval, returns grant_pending.
    prompts.grant = () => Promise.resolve(undefined)
    const first = assertContract(
      await invoke(cli, ['login', '--encrypt', '--no-open', '--json'], {
        env,
        tty: true,
      })
    ) as Result
    assert.equal(first.error?.code, 'grant_pending')
    assert.equal(saved().rootAddress, OWNER)

    // Second run: human re-runs login --encrypt -> prompts again and succeeds.
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    let asked = 0
    prompts.grant = () => {
      asked += 1
      return Promise.resolve(grant)
    }
    const second = assertContract(
      await invoke(cli, ['login', '--encrypt', '--no-open', '--json'], {
        env,
        tty: true,
      })
    ) as Result
    assert.equal(second.error, undefined, String(second.error?.message))
    assert.equal(asked, 1)
    assert.equal(saved().grantRequest, undefined)
  })

  test('non-interactive bare login on a newly approved --encrypt key is idempotent', async () => {
    await login(['--encrypt'])
    approve(saved().address, DEFAULT_SCOPES)
    const first = await login()
    const second = await login()
    assert.equal(first.error, undefined, String(first.error?.message))
    assert.equal(second.error, undefined, String(second.error?.message))
    assert.equal(saved().grantRequest?.node, 'groupKey')
  })

  test('batch grants import mixing saved group key and another group key suggests grants import, not login --fresh', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const a1 = await makeGrant({ sessionKey, group: 'a' })
    const a2 = await makeGrant({ sessionKey, group: 'b' })
    const other = await makeGrant({
      sessionKey,
      groupKey: OTHER_GROUP_KEY,
    })
    assert.equal((await grantsCmd(['import', a1])).error, undefined)

    const res = await grantsCmd(['import', a2, other])
    assert.equal(res.error?.code, 'grant_refused')
    assert.equal(res.error?.details?.reason, 'wrong-group-key')
    assert.deepEqual(steps(res), [
      ['user', undefined],
      ['agent', IMPORT],
    ])
    assert.deepEqual(
      saved().grants?.map((g) => g.node),
      ['group:a'],
      'saved Grants untouched'
    )
  })

  test('mismatched interactive paste of multiple Grants names every pasted node', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const docs = await makeGrant({ sessionKey, group: 'docs' })
    const notes = await makeGrant({ sessionKey, group: 'notes' })
    prompts.grant = () => Promise.resolve(`${docs},${notes}`)
    const res = assertContract(
      await invoke(
        cli,
        ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
        { env, tty: true }
      )
    ) as Result
    assert.equal(res.error?.code, 'grant_pending')
    assert.match(res.error?.message ?? '', /group docs/)
    assert.match(res.error?.message ?? '', /group notes/)
    assert.match(res.error?.message ?? '', /group photos/)
  })

  test('offline import refusal steps to grants request even when saved scopes omit addPieces', async () => {
    await login(['--scopes', 'createDataSet'])
    const key = saved()
    approve(key.address, ['createDataSet', 'addPieces'])
    assert.equal((await login(['--check'])).error, undefined)

    const expired = await makeGrant({
      sessionKey: key.privateKey as Hex,
      group: 'photos',
      expires: NOW - 60,
    })
    hooks.requests = 0
    const res = await grantsCmd(['import', expired])
    assert.equal(hooks.requests, 0)
    assert.equal(res.error?.code, 'grant_refused')
    assert.equal(res.error?.details?.reason, 'expired')
    assert.deepEqual(steps(res), [
      ['agent', 'filecoin grants request --network calibration --group photos'],
    ])
  })

  test('equal-expiry batch prefers newly issued Grant over replay of saved Grant in either order', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const expiry = NOW + 10 * 86_400
    const a = await makeGrant({ sessionKey, group: 'photos', expires: expiry })
    const b = await makeGrant({ sessionKey, group: 'photos', expires: expiry })
    assert.notEqual(a, b)
    assert.equal((await grantsCmd(['import', a])).error, undefined)

    // Paste new Grant B followed by already-saved Grant A -> B wins and completes renewal.
    prompts.grant = () => Promise.resolve(`${b},${a}`)
    const done = assertContract(
      await invoke(
        cli,
        ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
        { env, tty: true }
      )
    ) as Result
    assert.equal(done.error, undefined, String(done.error?.message))
    assert.equal(saved().grantRequest, undefined)
    assert.equal(saved().grants?.[0]?.text, b)
  })

  test('interactive grants request succeeds if another process imported the Grant while prompt was open', async () => {
    const key = await approvedPlain()
    const sessionKey = key.privateKey as Hex
    const g = await makeGrant({ sessionKey, group: 'photos' })
    prompts.grant = async () => {
      // Simulate another process importing G while the prompt waits.
      assert.equal((await grantsCmd(['import', g])).error, undefined)
      return g
    }
    const done = assertContract(
      await invoke(
        cli,
        ['grants', 'request', '--group', 'photos', '--no-open', '--json'],
        { env, tty: true }
      )
    ) as Result
    assert.equal(done.error, undefined, String(done.error?.message))
    assert.equal(saved().grantRequest, undefined)
    assert.equal(saved().grants?.[0]?.text, g)
  })

  test('login --encrypt revalidates scopes after the interactive paste prompt', async () => {
    await login(['--encrypt'])
    const key = saved()
    approve(key.address, DEFAULT_SCOPES)
    const grant = await makeGrant({ sessionKey: key.privateKey as Hex })
    prompts.grant = () => {
      // Owner revokes addPieces while the paste prompt is waiting.
      approve(key.address, ['addPieces'], 0n)
      return Promise.resolve(grant)
    }
    const done = assertContract(
      await invoke(cli, ['login', '--encrypt', '--no-open', '--json'], {
        env,
        tty: true,
      })
    ) as Result
    assert.equal(done.error?.code, 'permission_denied')
    assert.deepEqual(done.error?.details, { missing: ['addPieces'] })
    // The pasted Grant was still saved before the scope check failed.
    assert.equal(saved().grants?.[0]?.text, grant)
  })
})
