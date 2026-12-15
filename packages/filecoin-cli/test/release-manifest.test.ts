/**
 * Tests `scripts/release-manifest.ts`, the POSIX `install.sh`, and the Windows
 * `install.ps1` served by `apps/filecoin-api` against a local HTTP server (no
 * network calls).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  RELEASE_TARGETS,
  writeReleaseManifest,
} from '../scripts/release-manifest.ts'
import { cli } from '../src/cli.ts'
import { POSIX_ONLY, tempDir } from './helpers.ts'

const INSTALL_SH = fileURLToPath(
  new URL('../../../apps/filecoin-api/src/install.sh', import.meta.url)
)

const INSTALL_PS1 = fileURLToPath(
  new URL('../../../apps/filecoin-api/src/install.ps1', import.meta.url)
)

const WINDOWS_ONLY = { skip: process.platform !== 'win32' }

/** Detect whether `pwsh` is available on `PATH` for non-Windows syntax checks. */
function hasPwsh(): boolean {
  const res = spawnSync('pwsh', ['--version'], { stdio: 'ignore' })
  return res.status === 0
}

/** Run PowerShell with `args` and capture exit status and output. */
function runPowerShell(
  executable: string,
  args: string[],
  env: Record<string, string | undefined>
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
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
    child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }))
  })
}

/** Run `/bin/sh` with `INSTALL_SH` and capture exit status and output. */
function runInstallScript(
  env: Record<string, string | undefined>
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [INSTALL_SH], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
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
    child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }))
  })
}

test('cli configures manifestUrl on api.filecoin.io', () => {
  assert.equal(
    cli.options.update?.manifestUrl,
    'https://api.filecoin.io/latest.json'
  )
})

test('writeReleaseManifest writes checksums.txt and latest.json for all targets', async () => {
  const dir = await tempDir('filecoin-manifest-')
  const expectedHashes = new Map<string, string>()

  for (const [, filename] of RELEASE_TARGETS) {
    const content = Buffer.from(`binary:${filename}`)
    await writeFile(join(dir, filename), content)
    expectedHashes.set(
      filename,
      createHash('sha256').update(content).digest('hex')
    )
  }

  const { checksums, manifest } = await writeReleaseManifest({
    dir,
    version: 'v0.10.0',
    tag: 'filecoin-cli-v0.10.0',
  })

  assert.equal(manifest.version, '0.10.0')
  assert.equal(Object.keys(manifest.platforms).length, RELEASE_TARGETS.length)
  for (const [target, filename] of RELEASE_TARGETS) {
    assert.deepEqual(manifest.platforms[target], {
      url: `https://github.com/filecoin-project/agents/releases/download/filecoin-cli-v0.10.0/${filename}`,
      sha256: expectedHashes.get(filename),
    })
    assert.ok(
      checksums.includes(`${expectedHashes.get(filename)}  ${filename}`)
    )
  }

  const onDiskManifest = JSON.parse(
    await readFile(join(dir, 'latest.json'), 'utf8')
  )
  assert.deepEqual(onDiskManifest, manifest)
  assert.equal(await readFile(join(dir, 'checksums.txt'), 'utf8'), checksums)
})

test('writeReleaseManifest rejects when a target binary is missing', async () => {
  const dir = await tempDir('filecoin-manifest-missing-')
  await assert.rejects(
    () =>
      writeReleaseManifest({
        dir,
        version: '0.10.0',
        tag: 'filecoin-cli-v0.10.0',
      }),
    { code: 'ENOENT' }
  )
})

test(
  'install.sh installs latest and pinned versions and rejects bad checksums',
  POSIX_ONLY,
  async () => {
    const os = process.platform === 'darwin' ? 'darwin' : 'linux'
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const target = `${os}-${arch}`
    const binaryName = `filecoin-${target}`
    const binaryBody = Buffer.from('#!/bin/sh\necho "filecoin-stub 0.10.0"\n')
    const binaryHash = createHash('sha256').update(binaryBody).digest('hex')
    let tamper = false

    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            {
              version: '0.10.0',
              platforms: {
                [target]: {
                  url: `${origin}/filecoin-cli-v0.10.0/${binaryName}`,
                  sha256: binaryHash,
                },
              },
            },
            null,
            2
          )
        )
        return
      }
      if (req.url === '/filecoin-cli-v0.10.0/checksums.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${binaryHash}  ${binaryName}\n`)
        return
      }
      if (req.url === `/filecoin-cli-v0.10.0/${binaryName}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(tamper ? Buffer.from('corrupted') : binaryBody)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const installDir = join(await tempDir('filecoin-install-'), 'bin')

      // 1. Default install from latest.json.
      const latestRes = await runInstallScript({
        PATH: process.env.PATH,
        HOME: installDir,
        FILECOIN_INSTALL_DIR: installDir,
        FILECOIN_MANIFEST_URL: `${origin}/latest.json`,
      })
      assert.equal(latestRes.exitCode, 0, latestRes.stderr)
      const installedPath = join(installDir, 'filecoin')
      assert.deepEqual(await readFile(installedPath), binaryBody)
      assert.equal((await stat(installedPath)).mode & 0o111, 0o111)

      // 2. Pinned FILECOIN_VERSION install from checksums.txt.
      await chmod(installedPath, 0o644)
      const pinnedRes = await runInstallScript({
        PATH: process.env.PATH,
        HOME: installDir,
        FILECOIN_INSTALL_DIR: installDir,
        FILECOIN_VERSION: 'v0.10.0',
        FILECOIN_RELEASES_BASE_URL: origin,
      })
      assert.equal(pinnedRes.exitCode, 0, pinnedRes.stderr)
      assert.deepEqual(await readFile(installedPath), binaryBody)
      assert.equal((await stat(installedPath)).mode & 0o111, 0o111)

      // 3. Tampered download fails checksum verification, keeps previous binary,
      // and leaves no temporary install file behind.
      tamper = true
      const badRes = await runInstallScript({
        PATH: process.env.PATH,
        HOME: installDir,
        FILECOIN_INSTALL_DIR: installDir,
        FILECOIN_MANIFEST_URL: `${origin}/latest.json`,
      })
      assert.notEqual(badRes.exitCode, 0)
      assert.match(badRes.stderr, /SHA-256 checksum mismatch/)
      assert.deepEqual(await readFile(installedPath), binaryBody)
      assert.deepEqual(await readdir(installDir), ['filecoin'])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)

test('install.ps1 enforces strict mode, TLS 1.2+, HTTPS, SHA-256, and safe iex scoping', async () => {
  const script = await readFile(INSTALL_PS1, 'utf8')
  assert.match(script, /Set-StrictMode -Version Latest/)
  assert.match(script, /\$ErrorActionPreference = 'Stop'/)
  assert.match(script, /\[Net\.SecurityProtocolType\]::Tls12/)
  assert.match(script, /\[System\.Security\.Cryptography\.SHA256\]::Create\(\)/)
  assert.doesNotMatch(script, /\bGet-FileHash\b/)
  assert.match(
    script,
    /Move-Item -LiteralPath \$tmpFile -Destination \$destPath -Force/
  )
  // Preserve unexpanded `%VAR%` entries and REG_EXPAND_SZ in HKCU\Environment.
  assert.match(script, /DoNotExpandEnvironmentNames/)
  assert.match(script, /ExpandEnvironmentVariables/)
  assert.match(script, /\[Microsoft\.Win32\.RegistryValueKind\]::ExpandString/)
  assert.match(script, /SendMessageTimeout/)
  assert.doesNotMatch(script, /SetEnvironmentVariable\('Path'/)
  for (const envVar of [
    'FILECOIN_INSTALL_DIR',
    'FILECOIN_VERSION',
    'FILECOIN_MANIFEST_URL',
    'FILECOIN_RELEASES_BASE_URL',
    'FILECOIN_NO_MODIFY_PATH',
  ]) {
    assert.ok(script.includes(envVar), `expected ${envVar} in install.ps1`)
  }
  // Never call `exit` directly, which would close the caller's shell when piped to `iex`.
  assert.doesNotMatch(script, /^\s*exit\b/m)

  // Verify the script parses cleanly on POSIX machines where `pwsh` is installed.
  if (process.platform !== 'win32' && hasPwsh()) {
    const res = await runPowerShell(
      'pwsh',
      ['-NoProfile', '-File', INSTALL_PS1],
      { ...process.env, FILECOIN_NO_MODIFY_PATH: '1' }
    )
    assert.notEqual(res.exitCode, 0)
    assert.match(res.stderr, /this installer is for Windows/)
  }
})

test(
  'install.ps1 installs latest and pinned versions and rejects bad checksums on Windows',
  WINDOWS_ONLY,
  async () => {
    const binaryName = 'filecoin-windows-x64.exe'
    const binaryBody = Buffer.from('MZ-filecoin-stub-0.10.0')
    const binaryHash = createHash('sha256').update(binaryBody).digest('hex')
    let tamper = false

    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      if (req.url === '/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            {
              version: '0.10.0',
              platforms: {
                'windows-x64': {
                  url: `${origin}/filecoin-cli-v0.10.0/${binaryName}`,
                  sha256: binaryHash,
                },
              },
            },
            null,
            2
          )
        )
        return
      }
      if (req.url === '/filecoin-cli-v0.10.0/checksums.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${binaryHash}  ${binaryName}\n`)
        return
      }
      if (req.url === `/filecoin-cli-v0.10.0/${binaryName}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(tamper ? Buffer.from('corrupted') : binaryBody)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const installDir = join(await tempDir('filecoin-install-ps1-'), 'bin')
      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        FILECOIN_INSTALL_DIR: installDir,
        FILECOIN_NO_MODIFY_PATH: '1',
      }
      delete baseEnv.FILECOIN_VERSION
      delete baseEnv.FILECOIN_MANIFEST_URL
      delete baseEnv.FILECOIN_RELEASES_BASE_URL

      // 1. Default install from latest.json via `Invoke-Expression` (matching `irm ... | iex`).
      const escapedScript = INSTALL_PS1.replaceAll("'", "''")
      const latestRes = await runPowerShell(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Get-Content -Raw -LiteralPath '${escapedScript}' | Invoke-Expression`,
        ],
        {
          ...baseEnv,
          FILECOIN_MANIFEST_URL: `${origin}/latest.json`,
        }
      )
      assert.equal(latestRes.exitCode, 0, latestRes.stderr)
      const installedPath = join(installDir, 'filecoin.exe')
      assert.deepEqual(await readFile(installedPath), binaryBody)

      // 2. Pinned FILECOIN_VERSION install from checksums.txt.
      const pinnedRes = await runPowerShell(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1],
        {
          ...baseEnv,
          FILECOIN_VERSION: 'v0.10.0',
          FILECOIN_RELEASES_BASE_URL: origin,
        }
      )
      assert.equal(pinnedRes.exitCode, 0, pinnedRes.stderr)
      assert.deepEqual(await readFile(installedPath), binaryBody)

      // 3. Tampered download fails checksum verification, keeps previous binary,
      // and leaves no temporary install file behind.
      tamper = true
      const badRes = await runPowerShell(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1],
        {
          ...baseEnv,
          FILECOIN_MANIFEST_URL: `${origin}/latest.json`,
        }
      )
      assert.notEqual(badRes.exitCode, 0)
      assert.match(badRes.stderr, /SHA-256 checksum mismatch/)
      assert.deepEqual(await readFile(installedPath), binaryBody)
      assert.deepEqual(await readdir(installDir), ['filecoin.exe'])

      // 4. On ephemeral CI runners, verify the registry User PATH update preserves
      // REG_EXPAND_SZ and unexpanded `%VAR%` entries, then restore the original value.
      if (process.env.CI) {
        tamper = false
        const regCheckScript = [
          "$ErrorActionPreference = 'Stop'",
          "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
          "$pathName = @($key.GetValueNames() | Where-Object { $_ -ieq 'Path' }) | Select-Object -First 1",
          '$hadPath = -not [string]::IsNullOrEmpty($pathName)',
          "$origName = if ($hadPath) { $pathName } else { 'Path' }",
          "$origValue = if ($hadPath) { $key.GetValue($origName, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { $null }",
          '$origKind = if ($hadPath) { $key.GetValueKind($origName) } else { $null }',
          'try {',
          "  $seed = '%USERPROFILE%\\.filecoin-test-keep'",
          '  $key.SetValue($origName, $seed, [Microsoft.Win32.RegistryValueKind]::ExpandString)',
          '  $key.Dispose()',
          '  $key = $null',
          `  & '${escapedScript}'`,
          "  $verify = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
          '  try {',
          "    $after = [string]$verify.GetValue($origName, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
          '    $kind = $verify.GetValueKind($origName).ToString()',
          '    Write-Output "$kind|$after"',
          '  } finally { $verify.Dispose() }',
          '} finally {',
          '  if ($null -ne $key) { $key.Dispose() }',
          "  $restore = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
          '  try {',
          '    if ($hadPath) { $restore.SetValue($origName, $origValue, $origKind) } else { $restore.DeleteValue($origName, $false) }',
          '  } finally { $restore.Dispose() }',
          '}',
        ].join('\n')
        const pathEnv: Record<string, string | undefined> = {
          ...baseEnv,
          FILECOIN_MANIFEST_URL: `${origin}/latest.json`,
        }
        delete pathEnv.FILECOIN_NO_MODIFY_PATH
        const regRes = await runPowerShell(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            regCheckScript,
          ],
          pathEnv
        )
        assert.equal(regRes.exitCode, 0, regRes.stderr)
        const lastLine = regRes.stdout.trim().split(/\r?\n/).at(-1) ?? ''
        const [kind, afterPath = ''] = lastLine.split('|')
        assert.equal(kind, 'ExpandString', regRes.stdout)
        assert.ok(
          afterPath.includes('%USERPROFILE%\\.filecoin-test-keep'),
          `expected unexpanded %USERPROFILE% entry in: ${afterPath}`
        )
        assert.ok(
          afterPath.includes(installDir),
          `expected installDir in: ${afterPath}`
        )
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)
