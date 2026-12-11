/**
 * Runs smoke tests against a compiled standalone `filecoin` executable.
 * Vitest and `node --test` exercise Node rather than the compiled binary, so CI
 * runs this script on each target platform after `compile.ts` builds it.
 * All checks run locally against a stub RPC server except `upgrade --dry-run`,
 * which probes `https://api.filecoin.io/latest.json` and accepts either a valid
 * standalone result or `service_unavailable` when offline or unpublished.
 *
 * Pass the executable path as the first argument, or omit it to test the
 * default `dist-bin/filecoin-<os>-<arch>[.exe]` path.
 *
 * @see https://github.com/filecoin-project/agents/issues/259
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assertContract, type RunResult } from 'clipact/testing'
import pkg from '../package.json' with { type: 'json' }
import { defaultBinaryPath } from './binary-path.ts'

/** Options for spawning the compiled executable. */
interface RunOptions {
  cwd: string
  env: Record<string, string | undefined>
  timeoutMs?: number
}

/** Parse stdout as a JSON object, returning `undefined` otherwise. */
function parseJson(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Spawn `bin` directly without a TTY and capture stdout, stderr, and status. */
function runBinary(
  bin: string,
  args: string[],
  options: RunOptions
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options.timeoutMs ?? 15_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (exitCode, signal) => {
      resolvePromise({
        exitCode,
        signal,
        stdout,
        stderr,
        json: parseJson(stdout),
      })
    })
    child.stdin.end()
  })
}

/** Start a minimal local JSON-RPC server so `doctor` runs fast and offline. */
async function startStubRpc() {
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
    })
    req.on('end', () => {
      let id: unknown = 1
      try {
        id = (JSON.parse(body) as { id?: unknown }).id ?? 1
      } catch {
        // Keep default id for non-JSON requests.
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x1' }))
    })
  })
  await new Promise<void>((resolveListen) =>
    server.listen(0, '127.0.0.1', resolveListen)
  )
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolveClose) =>
        server.close(() => resolveClose())
      )
    },
  }
}

const bin = resolve(process.argv[2] ?? defaultBinaryPath())
const root = await mkdtemp(join(tmpdir(), 'filecoin-smoke-'))
const homeDir = join(root, 'home')
const projectDir = join(root, 'project')
const configDir = join(root, 'config')
const rpc = await startStubRpc()

/**
 * Isolated environment that keeps config, home, and telemetry away from the
 * host machine across Linux, macOS, and Windows, and strips inherited
 * `FILECOIN_*` variables so host settings cannot affect smoke results.
 */
const inheritedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('FILECOIN_'))
)
const baseEnv: Record<string, string | undefined> = {
  ...inheritedEnv,
  HOME: homeDir,
  USERPROFILE: homeDir,
  XDG_DATA_HOME: join(homeDir, '.local', 'share'),
  LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
  FILECOIN_CONFIG_DIR: configDir,
  FILECOIN_RPC_URL: rpc.url,
  DO_NOT_TRACK: '1',
  NO_UPDATE_NOTIFIER: '1',
}

/** Run one named smoke check and print a confirmation line on success. */
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn()
  process.stdout.write(`ok  ${name}\n`)
}

try {
  await mkdir(homeDir, { recursive: true })
  await mkdir(projectDir, { recursive: true })

  await check('--version', async () => {
    const res = await runBinary(bin, ['--version'], {
      cwd: projectDir,
      env: baseEnv,
    })
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.signal, null)
    assert.ok(
      res.stdout.trim().includes(pkg.version),
      `expected --version output "${res.stdout.trim()}" to include ${pkg.version}`
    )
  })

  await check('--help', async () => {
    const res = await runBinary(bin, ['--help'], {
      cwd: projectDir,
      env: baseEnv,
    })
    assert.equal(res.exitCode, 0, res.stderr)
    for (const token of [
      'filecoin',
      'put',
      'get',
      'doctor',
      'skills',
      'upgrade',
    ]) {
      assert.ok(
        res.stdout.includes(token),
        `expected --help output to include "${token}"`
      )
    }
  })

  await check('schema', async () => {
    const listRes = await runBinary(bin, ['schema', '--list'], {
      cwd: projectDir,
      env: baseEnv,
    })
    const listJson = assertContract(listRes) as {
      data: { name: string; version: string; commands: { command: string }[] }
    }
    assert.equal(listJson.data.name, 'filecoin')
    assert.equal(listJson.data.version, pkg.version)
    const names = listJson.data.commands.map((entry) => entry.command)
    for (const command of ['put', 'doctor', 'skills install', 'upgrade']) {
      assert.ok(
        names.includes(command),
        `expected schema --list to include "${command}"`
      )
    }

    const putRes = await runBinary(bin, ['schema', 'put'], {
      cwd: projectDir,
      env: baseEnv,
    })
    const putJson = assertContract(putRes) as {
      data: { command: string }
    }
    assert.equal(putJson.data.command, 'put')
  })

  await check('doctor --json', async () => {
    const res = await runBinary(bin, ['doctor', '--json'], {
      cwd: projectDir,
      env: baseEnv,
    })
    const json = assertContract(res) as {
      data: {
        update: { installMethod: string; version: string }
        checks: { name: string; ok: boolean; message: string }[]
      }
    }
    assert.equal(json.data.update.installMethod, 'standalone')
    assert.equal(json.data.update.version, pkg.version)
    const stateCheck = json.data.checks.find((c) => c.name === 'state')
    assert.equal(
      stateCheck?.ok,
      true,
      `state check failed: ${stateCheck?.message}`
    )
    const rpcCheck = json.data.checks.find((c) => c.name === 'rpc')
    assert.equal(rpcCheck?.ok, true, `rpc check failed: ${rpcCheck?.message}`)
  })

  await check('skills status, install, uninstall', async () => {
    const beforeRes = await runBinary(
      bin,
      ['skills', 'status', '--scope', 'project'],
      { cwd: projectDir, env: baseEnv }
    )
    const before = assertContract(beforeRes) as {
      data: { skills: { status: string }[] }
    }
    assert.ok(
      before.data.skills.length > 0,
      'expected bundled skills in status'
    )
    assert.ok(
      before.data.skills.every((copy) => copy.status === 'missing'),
      'expected project skills to be missing before install'
    )

    const installRes = await runBinary(
      bin,
      ['skills', 'install', '--scope', 'project'],
      { cwd: projectDir, env: baseEnv }
    )
    const installed = assertContract(installRes) as {
      data: { skills: { action: string; path: string }[] }
    }
    assert.ok(installed.data.skills.length > 0)
    for (const copy of installed.data.skills) {
      assert.equal(copy.action, 'installed')
      const skillMd = await readFile(join(copy.path, 'SKILL.md'), 'utf8')
      assert.ok(
        skillMd.length > 0,
        `expected non-empty SKILL.md in ${copy.path}`
      )
    }

    const afterRes = await runBinary(
      bin,
      ['skills', 'status', '--scope', 'project'],
      { cwd: projectDir, env: baseEnv }
    )
    const after = assertContract(afterRes) as {
      data: { skills: { status: string }[] }
    }
    assert.ok(
      after.data.skills.every((copy) => copy.status === 'current'),
      'expected project skills to be current after install'
    )

    const uninstallRes = await runBinary(
      bin,
      ['skills', 'uninstall', '--scope', 'project'],
      { cwd: projectDir, env: baseEnv }
    )
    const uninstalled = assertContract(uninstallRes) as {
      data: { skills: { action: string }[] }
    }
    assert.ok(
      uninstalled.data.skills.every((copy) => copy.action === 'removed'),
      'expected project skills to be removed by uninstall'
    )
  })

  await check('upgrade --dry-run', async () => {
    const res = await runBinary(bin, ['upgrade', '--dry-run'], {
      cwd: projectDir,
      env: baseEnv,
    })
    const json = assertContract(res) as {
      data?: { installMethod: string; status: string }
      error?: { code: string }
    }
    if (json.data) {
      assert.equal(json.data.installMethod, 'standalone')
      assert.ok(
        json.data.status === 'dry_run' || json.data.status === 'up_to_date',
        `unexpected upgrade status: ${json.data.status}`
      )
    } else {
      // Offline runs or runs before the first manifest is published return
      // `service_unavailable` from clipact's manifest fetch.
      assert.equal(json.error?.code, 'service_unavailable')
    }
  })

  await check('rejected flag (Zod without JIT)', async () => {
    const res = await runBinary(bin, ['ls', '--limit', '0'], {
      cwd: projectDir,
      env: {
        ...baseEnv,
        FILECOIN_SESSION_KEY: `0x${'42'.repeat(32)}`,
        FILECOIN_ROOT_ADDRESS: '0x1111111111111111111111111111111111111111',
      },
    })
    const json = assertContract(res) as {
      error?: { code: string }
    }
    assert.equal(res.exitCode, 1)
    assert.equal(json.error?.code, 'invalid_input')
  })
} finally {
  await rpc.close()
  await rm(root, { recursive: true, force: true })
}
