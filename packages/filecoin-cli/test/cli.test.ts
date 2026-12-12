/**
 * Runs `filecoin` in process through clipact's strict test harness: every result
 * must match its command's output schema, error codes must be declared, and
 * stdout must be one JSON object with `data` (exit 0) or `error` (exit 1). These
 * cases stay offline: no session, a pending login, or validation errors.
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assertContract,
  assertDefinitions,
  invoke,
  schemas,
} from 'clipact/testing'
import { beforeAll, test } from 'vitest'
import { cli } from '../src/cli.ts'
import { formatDisplayPath, safeToEcho } from '../src/errors.ts'
import { openConfig, tempDir } from './helpers.ts'

const SESSION_KEY = `0x${'11'.repeat(32)}`
const ROOT = '0x1111111111111111111111111111111111111111'

/** The folder of every run, as `FILECOIN_CONFIG_DIR`. */
const globalsEnv: Record<string, string> = {}

/** Runs the CLI in process and returns the asserted result and its `data`. */
async function run(
  args: string[],
  env: Record<string, string> = {}
): Promise<{
  json: Record<string, unknown>
  data: Record<string, unknown>
  stderr: string
}> {
  const result = await invoke(cli, args, { env: { ...globalsEnv, ...env } })
  const json = assertContract(result)
  return {
    json,
    data: (json.data ?? {}) as Record<string, unknown>,
    stderr: result.stderr,
  }
}

/** Error code of a result. */
function code(json: Record<string, unknown>): string | undefined {
  return (json.error as { code: string } | undefined)?.code
}

/** The config file every run reads. */
function config() {
  return openConfig(globalsEnv.FILECOIN_CONFIG_DIR)
}

beforeAll(async () => {
  // The folder, like globals and command input, comes from `invoke`'s env,
  // not process.env.
  globalsEnv.FILECOIN_CONFIG_DIR = join(await tempDir(), 'filecoin')
})

test('definitions are valid', () => assertDefinitions(cli))

test('schemas cover every command and mark credential inputs as secrets', () => {
  const all = schemas(cli)
  assert.deepEqual(Object.keys(all).sort(), [
    'datasets inspect',
    'datasets ls',
    'delete',
    'doctor',
    'get',
    'grants import',
    'grants ls',
    'grants request',
    'inspect',
    'login',
    'logout',
    'ls',
    'operations inspect',
    'operations ls',
    'operations resume',
    'put',
    'share',
    'skills install',
    'skills status',
    'skills uninstall',
    'status',
    'upgrade',
  ])
  const noSessionKeyFile = new Set(['login', 'grants request', 'grants import'])
  for (const [command, schema] of Object.entries(all)) {
    const props = Object.keys(
      (schema.input as { properties?: Record<string, unknown> }).properties ??
        {}
    )
    const expected = ['accessKey', 'sessionKey'].filter((k) =>
      props.includes(k)
    )
    const declared = Array.isArray(schema.secrets)
      ? (schema.secrets as string[])
      : []
    assert.deepEqual([...declared].sort(), expected, `${command} secrets`)
    const expectedFiles: Record<string, string> = {}
    if (props.includes('sessionKey') && !noSessionKeyFile.has(command)) {
      expectedFiles.sessionKey = '--session-key-file'
    }
    if (props.includes('accessKey')) {
      expectedFiles.accessKey = '--access-key-file'
    }
    assert.deepEqual(
      schema.secretFiles ?? {},
      expectedFiles,
      `${command} secretFiles`
    )
  }
})

test('root help and schema list the globals', async () => {
  const help = await invoke(cli, ['--help'])
  const environment = help.stdout.slice(help.stdout.indexOf('Environment'))
  for (const variable of [
    'FILECOIN_RPC_URL',
    'FILECOIN_CONSOLE_URL',
    'FILECOIN_API_URL',
    'FILECOIN_OUTPUT',
    'FILECOIN_AGENT',
    'FILECOIN_CONFIG_DIR',
    'NO_UPDATE_NOTIFIER',
    'FILECOIN_NO_UPDATE_NOTIFIER',
  ]) {
    assert.ok(environment.includes(variable), `${variable} not in help`)
  }
  const { data } = await run(['schema', '--list'])
  const { env } = data.globals as { env: Record<string, string> }
  assert.deepEqual(env, {
    rpcUrl: 'FILECOIN_RPC_URL',
    consoleUrl: 'FILECOIN_CONSOLE_URL',
    apiUrl: 'FILECOIN_API_URL',
  })
})

test('an invalid global is invalid input naming its variable', async () => {
  const { json } = await run(['status'], { FILECOIN_API_URL: 'not a url' })
  assert.equal(code(json), 'invalid_input')
  assert.ok(JSON.stringify(json).includes('FILECOIN_API_URL'))
})

test('doctor reports where each global came from', async () => {
  const { data } = await run(['doctor'], {
    FILECOIN_RPC_URL: 'http://127.0.0.1:1',
    FILECOIN_CONSOLE_URL: 'http://localhost:3000',
  })
  assert.deepEqual(data.rpcUrl, { value: 'http://127.0.0.1:1', source: 'env' })
  assert.deepEqual(data.consoleUrl, {
    value: 'http://localhost:3000',
    source: 'env',
  })
  assert.deepEqual(data.apiUrl, {
    value: 'https://api.filecoin.io',
    source: 'default',
  })
  assert.deepEqual(data.dir, {
    value: globalsEnv.FILECOIN_CONFIG_DIR,
    source: 'env',
    variable: 'FILECOIN_CONFIG_DIR',
  })
  const update = data.update as Record<string, unknown>
  assert.equal(update.version, cli.options.version)
  assert.equal(typeof update.installMethod, 'string')
  assert.equal(update.updateAvailable, false)
})

test('doctor reports cached update status without network calls', async () => {
  const dir = await tempDir()
  await writeFile(
    join(dir, 'update-check.json'),
    JSON.stringify({
      latestVersion: '99.0.0',
      lastAttemptedAt: '2026-12-11T00:00:00.000Z',
      lastSuccessfulAt: '2026-12-11T00:00:00.000Z',
    })
  )
  const result = await invoke(cli, ['doctor'], {
    env: {
      FILECOIN_CONFIG_DIR: dir,
      FILECOIN_RPC_URL: 'http://127.0.0.1:1',
      FILECOIN_NO_UPDATE_NOTIFIER: '1',
    },
  })
  const { update } = assertContract(result).data as {
    update: Record<string, unknown>
  }
  assert.equal(update.version, cli.options.version)
  assert.equal(update.updateAvailable, true)
  assert.equal(update.latestVersion, '99.0.0')
  assert.equal(update.notifierDisabled, true)
  assert.equal(update.disabledBy, 'FILECOIN_NO_UPDATE_NOTIFIER')
})

test('doctor reports the platform folder when FILECOIN_CONFIG_DIR is unset', async () => {
  const home = await tempDir()
  const result = await invoke(cli, ['doctor'], {
    env: { HOME: home, FILECOIN_RPC_URL: 'http://127.0.0.1:1' },
  })
  const { dir } = assertContract(result).data as {
    dir: { value: string; source: string; variable?: string }
  }
  assert.equal(dir.source, 'default')
  assert.equal(dir.variable, undefined)
  assert.ok(dir.value.startsWith(home), `${dir.value} is not under HOME`)
})

test('reads without a session have the agent start a login', async () => {
  const { json } = await run(['ls'])
  assert.equal(code(json), 'auth_required')
  assert.deepEqual(json.next, [
    {
      by: 'agent',
      command: 'filecoin login --network calibration',
      description:
        'Start a login, then relay the approval link it returns to the user',
    },
  ])
  // The step logs in on the network of the command that failed.
  const mainnet = await run(['ls', '--network', 'mainnet'])
  assert.deepEqual(
    (mainnet.json.next as { command?: string }[]).map((step) => step.command),
    ['filecoin login --network mainnet']
  )
})

test('put needs a session', async () => {
  assert.equal(code((await run(['put', './missing'])).json), 'auth_required')
})

test('put --dry-run describes a directory without a session', async () => {
  const dir = join(await tempDir(), 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'index.html'), '<h1>hello world</h1>')
  const { json, data } = await run(['put', dir, '--dry-run'])
  assert.ok('data' in json)
  assert.equal(data.dryRun, true)
  const estimate = data.estimate as Record<string, unknown>
  assert.equal(estimate.kind, 'folder')
  assert.equal(estimate.files, 1)
  assert.equal(estimate.authorization, 'login_required')
  assert.equal(estimate.cost, undefined)
})

test('put --dry-run counts hidden files only with --include-hidden', async () => {
  const dir = join(await tempDir(), 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'index.html'), '<h1>hello world</h1>')
  await writeFile(join(dir, '.env'), 'SECRET=1')
  for (const [flags, files] of [
    [[], 1],
    [['--include-hidden'], 2],
  ] as const) {
    const { data } = await run(['put', dir, '--dry-run', ...flags])
    assert.equal((data.estimate as Record<string, unknown>).files, files)
  }
})

test('delete needs --yes when no human can confirm', async () => {
  const { json } = await run(['delete', 'res_x'])
  assert.equal(code(json), 'confirmation_required')
  const reason = (json.error as { details: { reason: string } }).details.reason
  assert.match(reason, /cannot be undone/)
  assert.deepEqual(json.next, [
    {
      by: 'user',
      description: `Approve: ${reason}`,
    },
    {
      by: 'agent',
      command: 'filecoin delete res_x --yes',
      description: 'Run after the user agrees',
    },
  ])
  assert.equal(
    code((await run(['delete', 'res_x', '--yes'])).json),
    'auth_required'
  )
})

test('environment credentials scope local reads without a network call', async () => {
  const env = { FILECOIN_SESSION_KEY: SESSION_KEY, FILECOIN_ROOT_ADDRESS: ROOT }
  const { json, stderr } = await run(['operations', 'ls', '--debug'], env)
  assert.deepEqual(json, { data: { network: 'calibration', operations: [] } })
  assert.ok(!stderr.includes(SESSION_KEY.slice(2)), 'secret leaked to stderr')
  const ops = await run(['operations', 'resume', 'op_missing'], env)
  assert.equal(code(ops.json), 'not_found')
})

test('a session key without its owner is invalid input', async () => {
  const { json } = await run(['ls'], { FILECOIN_SESSION_KEY: SESSION_KEY })
  assert.equal(code(json), 'invalid_input')
})

test('secrets are rejected as flags', async () => {
  const { json } = await run(['ls', '--session-key', SESSION_KEY])
  assert.equal(code(json), 'invalid_input')
  assert.ok(!JSON.stringify(json).includes(SESSION_KEY.slice(2)))
})

test('sessionKey can be read from --session-key-file or stdin and stays redacted', async () => {
  const dir = await tempDir()
  const keyFile = join(dir, 'session.key')
  await writeFile(keyFile, `${SESSION_KEY}\n`)

  const fromFile = await run(
    ['operations', 'ls', '--session-key-file', keyFile, '--debug'],
    { FILECOIN_ROOT_ADDRESS: ROOT }
  )
  assert.deepEqual(fromFile.json, {
    data: { network: 'calibration', operations: [] },
  })
  assert.ok(!fromFile.stderr.includes(SESSION_KEY.slice(2)))
  assert.ok(fromFile.stderr.includes(`file:${keyFile}`))

  const fromStdin = await invoke(
    cli,
    ['operations', 'ls', '--session-key-file', '-', '--debug'],
    {
      env: { ...globalsEnv, FILECOIN_ROOT_ADDRESS: ROOT },
      stdin: `${SESSION_KEY}\n`,
    }
  )
  assert.deepEqual(assertContract(fromStdin), {
    data: { network: 'calibration', operations: [] },
  })
  assert.ok(!fromStdin.stderr.includes(SESSION_KEY.slice(2)))
  assert.ok(fromStdin.stderr.includes('stdin'))
})

test('command help uses <path> for --input and secretFiles without repeating Environment', async () => {
  const getHelp = (await invoke(cli, ['get', '--help'])).stdout
  assert.match(
    getHelp,
    /--access-key-file <path> +Access key \(fak1_…\) for a restricted #v1\/ share link \(secret; file or - for stdin; env: FILECOIN_ACCESS_KEY\)/
  )
  assert.match(
    getHelp,
    /--session-key-file <path> +Session key for CI, instead of the one saved by filecoin login \(secret; file or - for stdin; env: FILECOIN_SESSION_KEY\)/
  )
  assert.match(
    getHelp,
    /--input <path> +Read input fields as a JSON object from a file, or - for stdin/
  )
  assert.doesNotMatch(getHelp, /\nEnvironment:\n/)
  assert.doesNotMatch(getHelp, /<file\|->/)
})

test('login rejects unknown scopes and environment credentials', async () => {
  assert.equal(
    code((await run(['login', '--scopes', 'nope'])).json),
    'invalid_input'
  )
  assert.equal(
    code((await run(['login'], { FILECOIN_SESSION_KEY: SESSION_KEY })).json),
    'invalid_input'
  )
})

test('a pending login is reported with the approval link', async () => {
  const network = 'mainnet'
  config().set(`sessions.${network}`, {
    privateKey: SESSION_KEY,
    address: '0x2222222222222222222222222222222222222222',
    scopes: ['addPieces'],
    name: 'filecoin on laptop',
    fromBlock: '1',
    createdAt: new Date(0).toISOString(),
  })
  const status = await run(['status', '--network', network])
  const session = status.data.session as Record<string, unknown>
  assert.equal(session.state, 'pending')
  const url = new URL(String(session.url))
  assert.equal(url.pathname, '/console/setup')
  assert.equal(
    url.searchParams.get('authorize'),
    '0x2222222222222222222222222222222222222222'
  )
  assert.equal(url.searchParams.get('name'), 'filecoin on laptop')

  const ls = await run(['ls', '--network', network])
  assert.equal(code(ls.json), 'login_pending')
  assert.deepEqual(
    (ls.json.next as { by: string; command?: string }[]).map((step) => [
      step.by,
      step.command,
    ]),
    [
      ['user', undefined],
      ['agent', 'filecoin login --network mainnet --check'],
    ]
  )

  // The owner may have approved the key after login last checked, so logout
  // links the revoke page and asks the user to revoke it if they approved it.
  const logout = await run(['logout', '--network', network])
  assert.equal(logout.data.removed, true)
  const revoke = new URL(String(logout.data.revokeUrl))
  assert.equal(revoke.pathname, '/console/session-keys')
  assert.equal(
    revoke.searchParams.get('revoke'),
    '0x2222222222222222222222222222222222222222'
  )
  const next = logout.json.next as { by: string; description: string }[]
  assert.equal(next.length, 1)
  assert.equal(next[0]?.by, 'user')
  assert.match(String(next[0]?.description), /^If you approved session key/)
  assert.deepEqual(config().get(`forgotten.${network}`), {
    address: '0x2222222222222222222222222222222222222222',
  })

  // A second logout repeats the link and the step.
  const again = await run(['logout', '--network', network])
  assert.equal(again.data.removed, false)
  assert.equal(again.data.revokeUrl, logout.data.revokeUrl)
  assert.deepEqual(again.json.next, next)
  config().delete(`forgotten.${network}`)
})

test('logout of an approved key returns the console revoke link', async () => {
  const network = 'mainnet'
  config().set(`sessions.${network}`, {
    privateKey: SESSION_KEY,
    address: '0x2222222222222222222222222222222222222222',
    rootAddress: '0x1111111111111111111111111111111111111111',
    scopes: ['addPieces'],
    fromBlock: '1',
    expiresAt: '1800000000',
    createdAt: new Date(0).toISOString(),
  })
  const { data, json } = await run(['logout', '--network', network])
  assert.equal(data.removed, true)
  assert.equal(data.expiresAt, '2027-01-15T08:00:00.000Z')
  const next = json.next as { by: string; description: string }[]
  assert.equal(next.length, 1)
  assert.equal(next[0]?.by, 'user')
  assert.ok(next[0]?.description.includes(String(data.revokeUrl)))
  assert.ok(
    next[0]?.description.includes('0x2222222222222222222222222222222222222222')
  )
  assert.match(String(next[0]?.description), /stays valid on chain/)
  // config.json keeps the key's address and owner, never its private key.
  assert.deepEqual(config().get(`forgotten.${network}`), {
    address: '0x2222222222222222222222222222222222222222',
    rootAddress: '0x1111111111111111111111111111111111111111',
    expiresAt: '1800000000',
  })

  // A second logout repeats the link and the step.
  const again = await run(['logout', '--network', network])
  assert.deepEqual(again.json, {
    data: {
      network,
      removed: false,
      sessionAddress: '0x2222222222222222222222222222222222222222',
      revokeUrl: data.revokeUrl,
      expiresAt: data.expiresAt,
    },
    next,
  })
  config().delete(`forgotten.${network}`)
  const url = new URL(String(data.revokeUrl))
  assert.equal(url.pathname, '/console/session-keys')
  assert.equal(
    url.searchParams.get('revoke'),
    '0x2222222222222222222222222222222222222222'
  )
  assert.equal(url.searchParams.get('network'), network)
})

test('console links name the agent and drop their tags on opt-out', async () => {
  const network = 'mainnet'
  config().set(`sessions.${network}`, {
    privateKey: SESSION_KEY,
    address: '0x2222222222222222222222222222222222222222',
    scopes: ['addPieces'],
    fromBlock: '1',
    createdAt: new Date(0).toISOString(),
  })
  /** The pending session's approval link from `filecoin status`. */
  const approvalLink = async (env: Record<string, string> = {}) => {
    const { data } = await run(['status', '--network', network], env)
    return new URL(String((data.session as { url: string }).url))
  }
  /** The link's `utm_*` parameter names. */
  const utmKeys = (url: URL) =>
    [...url.searchParams.keys()].filter((key) => key.startsWith('utm_'))

  const tagged = await approvalLink({ AI_AGENT: 'claude-code' })
  assert.equal(tagged.searchParams.get('utm_term'), 'login')
  assert.equal(tagged.searchParams.get('utm_content'), 'claude-code')
  // FILECOIN_AGENT forces agent mode when no agent is detected.
  const forced = await approvalLink({ FILECOIN_AGENT: '1' })
  assert.equal(forced.searchParams.get('utm_content'), 'unknown')

  // clipact's telemetry opt-outs drop the tags.
  assert.deepEqual(utmKeys(await approvalLink({ DO_NOT_TRACK: '1' })), [])
  assert.deepEqual(utmKeys(await approvalLink({ FILECOIN_TELEMETRY: '0' })), [])
  config().delete(`sessions.${network}`)
})

test('logout without a session is a no-op', async () => {
  const { json } = await run(['logout'], { FILECOIN_NETWORK: 'mainnet' })
  assert.deepEqual(json, { data: { network: 'mainnet', removed: false } })
})

test('status without a session reports none', async () => {
  const { json } = await run(['status'])
  assert.deepEqual(json, {
    data: { network: 'calibration', session: { state: 'none' } },
  })
})

test('formatDisplayPath and safeToEcho handle control, zero-width, line-separator, and bidi characters', () => {
  assert.equal(
    formatDisplayPath('report\x1b[2J\x07\n\u200b\u2028\u202e\ufeff.txt'),
    'report\\x1b[2J\\x07\\n\\u200b\\u2028\\u202e\\ufeff.txt'
  )
  assert.equal(
    formatDisplayPath('/tmp/café-日本語.txt'),
    '/tmp/café-日本語.txt'
  )
  assert.equal(safeToEcho('bafy123'), true)
  assert.equal(safeToEcho('bad\x1b[31m'), false)
  assert.equal(safeToEcho('bad\u202e'), false)
  assert.equal(safeToEcho('bad\u200b'), false)
})
