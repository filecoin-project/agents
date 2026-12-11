/**
 * Tests `scripts/release-manifest.ts` and the POSIX `install.sh` served by
 * `apps/filecoin-api` against a local HTTP server (no network calls).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  RELEASE_TARGETS,
  writeReleaseManifest,
} from '../scripts/release-manifest.ts'
import { cli } from '../src/cli.ts'
import { POSIX_ONLY, tempDir } from './helpers.ts'

const INSTALL_SH = fileURLToPath(
  new URL('../../../apps/filecoin-api/src/install.sh', import.meta.url)
)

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
