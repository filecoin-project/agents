/**
 * Runs `filecoin login` in process against a fake JSON-RPC server that serves
 * the session-key registry's events and expiries. Covers how a saved key is
 * resumed, confirmed, reused, protected, and replaced.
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
import { approve, EARLIER, OWNER, useRegistry } from './registry.ts'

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
    next?: { by: string; command?: string }[]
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

test('bare login while pending keeps the saved request', async () => {
  await login(CUSTOM)
  const key = saved()
  const again = await login()
  assert.equal(again.error?.code, 'login_pending')
  const url = new URL(String(again.error?.details?.url))
  assert.equal(url.searchParams.get('scopes'), 'createDataSet,addPieces')
  assert.equal(url.searchParams.get('name'), 'logo sharing')
  assert.equal(url.searchParams.get('days'), '1')
  assert.equal(saved().address, key.address)
})

test('--check confirms a pending key and never makes one', async () => {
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
  approve(key.address, ['createDataSet', 'addPieces'])
  const done = await login(['--check'])
  assert.equal(done.data?.address, key.address)

  const mixed = await login(['--check', '--fresh'])
  assert.equal(mixed.error?.code, 'invalid_input')
})

test('more scopes on a pending key that was approved keep the approval', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  assert.equal(saved().rootAddress, undefined, 'not confirmed yet')

  const wider = await login(['--scopes', 'schedulePieceRemovals'])
  assert.equal(wider.error?.code, 'session_conflict')
  assert.equal(wider.error?.details?.state, 'approved')
  assert.equal(saved().address, key.address)
  assert.equal(saved().rootAddress, OWNER, 'the approval is saved')
  // The user decides on the replacement, which the agent then runs.
  assert.deepEqual(
    wider.next?.map((step) => [step.by, step.command]),
    [
      ['agent', 'filecoin login --network calibration --check'],
      ['user', undefined],
      [
        'agent',
        'filecoin login --network calibration --fresh --scopes schedulePieceRemovals',
      ],
    ]
  )
})

test('more scopes on a key still pending need --fresh', async () => {
  await login(CUSTOM)
  const key = saved()
  const wider = await login(['--scopes', 'schedulePieceRemovals'])
  assert.equal(wider.error?.code, 'session_conflict')
  assert.equal(wider.error?.details?.state, 'pending')
  assert.ok(wider.error?.details?.url)
  assert.deepEqual(
    wider.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --check'],
      ['user', undefined],
      [
        'agent',
        'filecoin login --network calibration --fresh --scopes schedulePieceRemovals',
      ],
    ]
  )
  assert.equal(saved().address, key.address)
})

test('a subset of a saved key reuses it', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  // Pending: the saved key is confirmed with all its scopes.
  const pending = await login(['--scopes', 'addPieces'])
  assert.deepEqual(pending.data?.scopes, ['createDataSet', 'addPieces'])
  // Approved: only the requested scopes are reported.
  const approved = await login(['--scopes', 'addPieces'])
  assert.deepEqual(approved.data?.scopes, ['addPieces'])
  assert.equal(saved().address, key.address)
})

test('--fresh replaces a key and keeps its request', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'])
  const fresh = await login(['--fresh'])
  assert.equal(fresh.error?.code, 'login_pending')
  const next = saved()
  assert.notEqual(next.address, key.address)
  assert.deepEqual(next.scopes, ['createDataSet', 'addPieces'])
  assert.equal(next.name, 'logo sharing')
  assert.equal(next.days, 1)
})

test('an expired key is renewed with the same request', async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'], EARLIER)
  // The approval was found while it was live.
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

test('a key approved with fewer scopes is permission_denied', async () => {
  await login()
  const key = saved()
  approve(key.address, ['addPieces'])
  const result = await login()
  assert.equal(result.error?.code, 'permission_denied')
  // The key still holds addPieces, so the user decides whether to replace it.
  assert.deepEqual(
    result.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --fresh'],
    ]
  )
  assert.equal(saved().address, key.address)
  assert.equal((await login()).error?.code, 'permission_denied')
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

test("an expired key with a scope it never requested is the user's to replace", async () => {
  await login(CUSTOM)
  const key = saved()
  approve(key.address, ['createDataSet', 'addPieces'], EARLIER)
  config().set('sessions.calibration', { ...key, rootAddress: OWNER })
  const fresh = 'filecoin login --network calibration --fresh'
  assert.deepEqual(await putSteps(), [['agent', fresh]])

  // The owner also granted a scope the saved request doesn't name.
  approve(key.address, ['schedulePieceRemovals'])
  assert.deepEqual(await putSteps(), [
    ['user', undefined],
    ['agent', fresh],
  ])
  const check = await login(['--check'])
  assert.equal(check.error?.code, 'session_expired')
  assert.deepEqual(
    check.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration'],
    ]
  )
})

test("a key the owner approved for other scopes is the user's to replace", async () => {
  await login()
  const key = saved()
  approve(key.address, ['terminateService'])
  const result = await login()
  assert.equal(result.error?.code, 'permission_denied')
  assert.deepEqual(
    result.next?.map((step) => [step.by, step.command]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network calibration --fresh'],
    ]
  )
})

test('an expired key from the environment gets no login step', async () => {
  const privateKey = generatePrivateKey()
  approve(privateKeyToAccount(privateKey).address, PUT_SCOPES, EARLIER)
  assert.deepEqual(
    await putSteps({ sessionKey: privateKey, rootAddress: OWNER }),
    [['user', undefined]]
  )
})
