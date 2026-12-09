/**
 * Runs `filecoin login` in process against a fake JSON-RPC server that serves
 * the session-key registry's events and expiries. Covers how a saved key is
 * resumed, confirmed, reused, updated in place, and replaced.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isCliError } from 'clipact'
import { assertContract, invoke } from 'clipact/testing'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { type CreateAppOptions, createApp } from '../src/app.ts'
import { PUT_SCOPES } from '../src/auth/scopes.ts'
import { requireSession } from '../src/auth/session.ts'
import { cli } from '../src/cli.ts'
import type { StoredSession } from '../src/config.ts'
import { openConfig, tempDir } from './helpers.ts'
import {
  approve,
  EARLIER,
  hooks,
  LATER,
  OWNER,
  useRegistry,
} from './registry.ts'

/** Env of every run: a temporary folder (`FILECOIN_CONFIG_DIR`) and the fake RPC. */
const env = useRegistry()

/** The config file every run reads. */
function config() {
  return openConfig(env.FILECOIN_CONFIG_DIR as string)
}

/** Runs `filecoin login` with `args` and returns the asserted JSON result. */
async function login(args: string[] = []) {
  const result = await invoke(cli, ['login', ...args], { env })
  return assertContract(result) as {
    data?: Record<string, unknown>
    error?: { code: string; details?: Record<string, unknown> }
    next?: { by: string; command?: string; description?: string }[]
  }
}

/** The saved calibration session. */
function saved(): StoredSession {
  const session = config().get('sessions.calibration')
  assert.ok(session, 'no saved session')
  return session
}

const CUSTOM = [
  '--name',
  'logo sharing',
  '--days',
  '1',
  '--scopes',
  'createDataSet',
  '--scopes',
  'addPieces',
]

test('bare login confirms a pending key with custom scopes', async () => {
  const first = await login(CUSTOM)
  assert.equal(first.error?.code, 'login_pending')
  assert.deepEqual(
    first.next?.map((step) => step.command),
    [undefined, 'filecoin login --network calibration --check']
  )
  const key = saved()

  approve(key.address, ['createDataSet', 'addPieces'])
  const second = await login()
  assert.deepEqual(second.data?.scopes, ['createDataSet', 'addPieces'])
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, OWNER)
})

test('a new login drops the record of the key logout forgot', async () => {
  config().set('forgotten.calibration', {
    address: '0x2222222222222222222222222222222222222222',
    rootAddress: OWNER,
  })
  assert.equal((await login()).error?.code, 'login_pending')
  assert.equal(config().get('forgotten.calibration'), undefined)
})

test('bare login or widening while pending keeps the same key in one scan', async () => {
  await login(CUSTOM)
  const key = saved()
  const again = await login()
  assert.equal(again.error?.code, 'login_pending')
  const url = new URL(String(again.error?.details?.url))
  assert.equal(url.searchParams.get('scopes'), 'createDataSet,addPieces')
  assert.equal(url.searchParams.get('name'), 'logo sharing')
  assert.equal(url.searchParams.get('days'), '1')
  assert.equal(saved().address, key.address)

  hooks.requests = 0
  const wider = await login(['--scopes', 'schedulePieceRemovals'])
  assert.equal(hooks.requests, 2, 'one eth_blockNumber + one eth_getLogs')
  assert.equal(wider.error?.code, 'login_pending')
  assert.equal(
    new URL(String(wider.error?.details?.url)).searchParams.get('scopes'),
    'createDataSet,addPieces,schedulePieceRemovals'
  )
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, undefined)
})

test('--check confirms a pending key, rejects conflicting flags, and never waits', async () => {
  const none = await login(['--check'])
  assert.equal(none.error?.code, 'auth_required')
  assert.deepEqual(
    none.next?.map((step) => [step.by, step.command]),
    [['agent', 'filecoin login --network calibration']]
  )
  assert.equal(config().get('sessions.calibration'), undefined)

  await login(CUSTOM)
  const key = saved()
  assert.equal((await login(['--check'])).error?.code, 'login_pending')
  // Interactive human --check on a pending key returns immediately without waiting.
  const ttyCheck = assertContract(
    await invoke(cli, ['login', '--check', '--no-open', '--json'], {
      env,
      tty: true,
    })
  ) as { error?: { code: string } }
  assert.equal(ttyCheck.error?.code, 'login_pending')
  assert.equal(saved().address, key.address)

  approve(key.address, ['createDataSet', 'addPieces'])
  const done = await login(['--check'])
  assert.equal(done.data?.sessionAddress, key.address.toLowerCase())

  assert.equal(
    (await login(['--check', '--name', 'other'])).error?.code,
    'invalid_input'
  )
  assert.equal((await login(['--fresh'])).error?.code, 'invalid_input')
})

test('more scopes on a pending key that was approved keep the approval and widen the same key', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  assert.equal(saved().rootAddress, undefined, 'not confirmed yet')

  hooks.calls = 0
  const wider = await login(['--scopes', 'schedulePieceRemovals'])
  assert.equal(hooks.calls, 1, 'single expiry multicall')
  assert.equal(wider.error?.code, 'login_pending')
  assert.match(String(wider.next?.[0]?.description), new RegExp(OWNER))
  const url = new URL(String(wider.error?.details?.url))
  assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
  assert.equal(
    url.searchParams.get('scopes'),
    'createDataSet,addPieces,schedulePieceRemovals'
  )
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, OWNER, 'the approval is saved')
  assert.deepEqual(saved().scopes, [
    'createDataSet',
    'addPieces',
    'schedulePieceRemovals',
  ])
  assert.deepEqual(
    wider.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --check'],
    ]
  )

  // Once the owner authorizes the missing scope, --check confirms the same key.
  approve(key.address, ['schedulePieceRemovals'])
  const confirmed = await login(['--check'])
  assert.equal(confirmed.error, undefined)
  assert.equal(confirmed.data?.sessionAddress, key.address.toLowerCase())
  assert.deepEqual(confirmed.data?.scopes, [
    'createDataSet',
    'addPieces',
    'schedulePieceRemovals',
  ])
})

test('a subset of a saved key reuses it and keeps the earliest expiry across all saved scopes', async () => {
  await login(CUSTOM)
  const key = saved()
  const earlierLive = LATER
  const laterLive = LATER + 3600n
  approve(key.address, ['createDataSet'], laterLive)
  approve(key.address, ['addPieces'], earlierLive)
  // Pending: the saved key is confirmed with all its scopes.
  const pending = await login(['--scopes', 'addPieces'])
  assert.deepEqual(pending.data?.scopes, ['createDataSet', 'addPieces'])
  // Approved: only the requested scopes are reported, while config keeps earliest expiry.
  const approved = await login(['--scopes', 'createDataSet'])
  assert.deepEqual(approved.data?.scopes, ['createDataSet'])
  assert.equal(saved().address, key.address)
  assert.equal(saved().expiresAt, earlierLive.toString())
})

test('expanding already-live scopes persists them and passing live scopes drops unapproved or expired ones', async () => {
  await login(['--scopes', 'createDataSet'])
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  assert.equal((await login(['--check'])).error, undefined)

  // Expanding an already-live scope persists the merged list.
  const expanded = await login(['--scopes', 'addPieces'])
  assert.equal(expanded.error, undefined)
  assert.deepEqual(saved().scopes, ['createDataSet', 'addPieces'])

  // A second widening preserves an earlier unapproved scope instead of dropping it.
  assert.equal(
    (await login(['--scopes', 'schedulePieceRemovals'])).error?.code,
    'login_pending'
  )
  const secondWiden = await login(['--scopes', 'terminateService'])
  assert.equal(secondWiden.error?.code, 'login_pending')
  const widenUrl = new URL(String(secondWiden.error?.details?.url))
  assert.equal(widenUrl.searchParams.get('name'), null)
  assert.equal(widenUrl.searchParams.get('days'), null)
  assert.deepEqual(saved().scopes, [
    'createDataSet',
    'addPieces',
    'schedulePieceRemovals',
    'terminateService',
  ])

  // Declined widening: --check offers a step to drop unapproved scopes and keep live ones.
  const denied = await login(['--check'])
  assert.equal(denied.error?.code, 'permission_denied')
  assert.doesNotMatch(denied.next?.[0]?.description ?? '', /[?&](name|days)=/)
  assert.deepEqual(
    denied.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --check'],
      [
        'agent',
        'filecoin login --network calibration --scopes createDataSet --scopes addPieces',
      ],
    ]
  )

  // Passing only live scopes drops the unapproved scope (and any expired scope).
  approve(key.address, ['createDataSet'], EARLIER)
  const narrowed = await login(['--scopes', 'addPieces'])
  assert.equal(narrowed.error, undefined)
  assert.deepEqual(saved().scopes, ['addPieces'])
  assert.equal((await login(['--check'])).error, undefined)
})

test('changed --days, --name, or interactive scope widening updates the same approved key in place', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  assert.equal((await login(['--check'])).error, undefined)

  // Matching --name and --days stay idempotent when the key is fresh.
  assert.equal(
    (await login(['--name', 'logo sharing', '--days', '1'])).error,
    undefined
  )

  // Changing --name and --days re-authorizes without overwriting saved metadata before approval.
  const updated = await login(['--name', 'renamed', '--days', '90'])
  assert.equal(updated.error?.code, 'login_pending')
  const url = new URL(String(updated.error?.details?.url))
  assert.equal(url.searchParams.get('authorize'), key.address.toLowerCase())
  assert.equal(url.searchParams.get('name'), 'renamed')
  assert.equal(url.searchParams.get('days'), '90')
  assert.equal(saved().address, key.address)
  assert.equal(saved().name, 'logo sharing')
  assert.equal(saved().days, 1)
  // Repeating --name after a canceled approval returns a fresh link without overwriting days.
  const renamedOnly = await login(['--name', 'renamed'])
  assert.equal(renamedOnly.error?.code, 'login_pending')
  const renameUrl = new URL(String(renamedOnly.error?.details?.url))
  assert.equal(renameUrl.searchParams.get('name'), 'renamed')
  assert.equal(renameUrl.searchParams.get('days'), null)

  // Interactive --days and --scopes update waits until on-chain expiry changes and scopes are live.
  const extended = LATER + 90n * 86_400n
  setTimeout(
    () =>
      approve(
        key.address,
        ['createDataSet', 'addPieces', 'schedulePieceRemovals'],
        extended
      ),
    100
  )
  const waited = assertContract(
    await invoke(
      cli,
      [
        'login',
        '--scopes',
        'schedulePieceRemovals',
        '--days',
        '30',
        '--no-open',
        '--json',
        '--timeout',
        '10',
      ],
      { env, tty: true }
    )
  ) as {
    data?: Record<string, unknown>
    error?: { code: string; details?: Record<string, unknown> }
  }
  assert.equal(waited.error, undefined, JSON.stringify(waited.error))
  assert.equal(waited.data?.sessionAddress, key.address.toLowerCase())
  assert.equal(saved().expiresAt, extended.toString())
  assert.equal(saved().days, 30)

  // Re-running with the same --days when nearing expiry renews in place.
  approve(
    key.address,
    ['createDataSet', 'addPieces', 'schedulePieceRemovals'],
    BigInt(Math.floor(Date.now() / 1000) + 3600)
  )
  assert.equal((await login(['--days', '30'])).error?.code, 'login_pending')
  assert.equal(saved().address, key.address)
})

test('logout then login replaces a live key with a new one', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  assert.equal((await login(['--check'])).error, undefined)

  const out = assertContract(await invoke(cli, ['logout'], { env })) as {
    data?: Record<string, unknown>
  }
  assert.equal(out.data?.removed, true)
  assert.equal(config().get('sessions.calibration'), undefined)

  const fresh = await login()
  assert.equal(fresh.error?.code, 'login_pending')
  assert.notEqual(saved().address, key.address)
})

test('an expired key is renewed with the same request', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'], EARLIER)
  config().set('sessions.calibration', { ...key, rootAddress: OWNER })

  const check = await login(['--check'])
  assert.equal(check.error?.code, 'session_expired')
  assert.deepEqual(
    check.next?.map((step) => [step.by, step.command]),
    [['agent', 'filecoin login --network calibration']]
  )
  assert.equal(saved().address, key.address)

  const renewed = await login()
  assert.equal(renewed.error?.code, 'login_pending')
  const next = saved()
  assert.notEqual(next.address, key.address)
  assert.deepEqual(next.scopes, ['createDataSet', 'addPieces'])
  assert.equal(next.name, 'logo sharing')
})

test('a key approved with fewer or other scopes is permission_denied and re-authorizes on login', async () => {
  await login()
  const key = saved()
  approve(key.address, ['addPieces'])
  const result = await login()
  assert.equal(result.error?.code, 'permission_denied')
  assert.deepEqual(
    result.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --check'],
    ]
  )
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, OWNER)

  // --check continues to report permission_denied; login re-authorizes the same key.
  assert.equal((await login(['--check'])).error?.code, 'permission_denied')
  const reauth = await login()
  assert.equal(reauth.error?.code, 'login_pending')
  assert.equal(saved().address, key.address)
})

/**
 * The `[by, command]` pairs of the `session_expired` that `requireSession`
 * returns for a put.
 */
async function putSteps(options: Partial<CreateAppOptions> = {}) {
  const app = createApp({
    config: config(),
    dir: await tempDir(),
    rpcUrl: env.FILECOIN_RPC_URL,
    ...options,
  })
  try {
    await requireSession(app, PUT_SCOPES)
  } catch (error) {
    assert.ok(isCliError(error))
    assert.equal(error.code, 'session_expired')
    return error.next?.map((step) => [step.by, step.command])
  }
  assert.fail('requireSession accepted the key')
}

test('an expired key with another live scope keeps the same key on login', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'], EARLIER)
  config().set('sessions.calibration', { ...key, rootAddress: OWNER })
  const cmd = 'filecoin login --network calibration'
  assert.deepEqual(await putSteps(), [['agent', cmd]])

  // The owner also granted a scope the saved request doesn't name.
  approve(key.address, ['schedulePieceRemovals'])
  assert.deepEqual(await putSteps(), [['agent', cmd]])
  const check = await login(['--check'])
  assert.equal(check.error?.code, 'session_expired')
  assert.deepEqual(
    check.next?.map((step) => [step.by, step.command]),
    [['agent', cmd]]
  )

  // Running login re-authorizes the same key so schedulePieceRemovals is not lost.
  const reauth = await login()
  assert.equal(reauth.error?.code, 'login_pending')
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, OWNER)
})

test('an expired key from the environment gets no login step', async () => {
  const privateKey = generatePrivateKey()
  approve(privateKeyToAccount(privateKey).address, PUT_SCOPES, EARLIER)
  assert.deepEqual(
    await putSteps({ sessionKey: privateKey, rootAddress: OWNER }),
    [['user', undefined]]
  )
})
