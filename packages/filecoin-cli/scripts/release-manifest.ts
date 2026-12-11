/**
 * Generates `checksums.txt` and `latest.json` (in clipact's release manifest
 * format) from a directory of compiled standalone `filecoin` executables.
 * Used by `.github/workflows/release.yml` before uploading assets to GitHub
 * Releases.
 *
 * Usage:
 *   node scripts/release-manifest.ts --dir release-assets --version 0.9.0 --tag filecoin-cli-v0.9.0
 *
 * @see https://github.com/filecoin-project/agents/issues/259
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Target platform key and executable filename pairs shipped per release. */
export const RELEASE_TARGETS = [
  ['darwin-arm64', 'filecoin-darwin-arm64'],
  ['darwin-x64', 'filecoin-darwin-x64'],
  ['linux-arm64', 'filecoin-linux-arm64'],
  ['linux-x64', 'filecoin-linux-x64'],
  ['windows-x64', 'filecoin-windows-x64.exe'],
] as const

/** Options for {@link writeReleaseManifest}. */
export interface ReleaseManifestOptions {
  /** Directory containing all compiled release executables. */
  dir: string
  /** Release version without a leading `v` (for example `0.9.0`). */
  version: string
  /** GitHub release tag (for example `filecoin-cli-v0.9.0`). */
  tag: string
  /** GitHub repository slug (default: `filecoin-project/agents`). */
  repo?: string
}

/** Generated release manifest matching `clipact`'s `ReleaseManifest` schema. */
export interface GeneratedManifest {
  version: string
  platforms: Record<string, { url: string; sha256: string }>
}

/**
 * Hash every target binary in `options.dir`, write `checksums.txt` and
 * `latest.json` into `options.dir`, and return both generated payloads.
 */
export async function writeReleaseManifest(
  options: ReleaseManifestOptions
): Promise<{ checksums: string; manifest: GeneratedManifest }> {
  const version = options.version.replace(/^v/, '')
  const repo = options.repo ?? 'filecoin-project/agents'
  const baseUrl = `https://github.com/${repo}/releases/download/${options.tag}`
  const checksumLines: string[] = []
  const platforms: Record<string, { url: string; sha256: string }> = {}

  for (const [target, filename] of RELEASE_TARGETS) {
    const filePath = join(options.dir, filename)
    const bytes = await readFile(filePath)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    checksumLines.push(`${sha256}  ${filename}`)
    platforms[target] = {
      url: `${baseUrl}/${filename}`,
      sha256,
    }
  }

  const checksums = `${checksumLines.join('\n')}\n`
  const manifest: GeneratedManifest = { version, platforms }
  await writeFile(join(options.dir, 'checksums.txt'), checksums, 'utf8')
  await writeFile(
    join(options.dir, 'latest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  )
  return { checksums, manifest }
}

/** Parse `--dir`, `--version`, `--tag`, and optional `--repo` CLI flags. */
function parseArgs(argv: string[]): ReleaseManifestOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg?.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq === -1) {
      const next = argv[++i]
      if (!next) throw new Error(`${arg} requires a value`)
      values.set(arg.slice(2), next)
    } else {
      values.set(arg.slice(2, eq), arg.slice(eq + 1))
    }
  }
  const dir = values.get('dir')
  const version = values.get('version')
  const tag = values.get('tag')
  if (!dir || !version || !tag) {
    throw new Error(
      'Required flags: --dir <path> --version <semver> --tag <tag>'
    )
  }
  return { dir, version, tag, repo: values.get('repo') }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2))
  const { manifest } = await writeReleaseManifest(options)
  process.stdout.write(
    `Wrote checksums.txt and latest.json for ${manifest.version} (${Object.keys(manifest.platforms).length} targets)\n`
  )
}
