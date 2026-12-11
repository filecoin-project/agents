import { join } from 'node:path'

/** Platform names used in compiled binary filenames. */
const PLATFORM_NAMES: Record<string, string> = {
  darwin: 'darwin',
  linux: 'linux',
  win32: 'windows',
}

/**
 * Return the default output path for the current host's compiled `filecoin`
 * executable under `dist-bin/` (for example `dist-bin/filecoin-darwin-arm64` or
 * `dist-bin/filecoin-windows-x64.exe`).
 */
export function defaultBinaryPath(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const os = PLATFORM_NAMES[platform] ?? platform
  const ext = platform === 'win32' ? '.exe' : ''
  return join('dist-bin', `filecoin-${os}-${arch}${ext}`)
}
