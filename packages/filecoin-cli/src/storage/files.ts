import { type FileHandle, link, lstat, rename, rm } from 'node:fs/promises'
import { outputExists } from './get.ts'

/**
 * Write all of `bytes` at the handle's position: `FileHandle.write` may
 * write fewer bytes than given.
 */
export async function writeAll(
  handle: FileHandle,
  bytes: Uint8Array
): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset)
    if (bytesWritten === 0) throw new Error('A write made no progress.')
    offset += bytesWritten
  }
}

/**
 * Read exactly `length` bytes at `position`, or undefined when the file
 * ends first: `FileHandle.read` may read fewer bytes than asked.
 */
export async function readFully(
  handle: FileHandle,
  position: number,
  length: number
): Promise<Uint8Array | undefined> {
  const bytes = new Uint8Array(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(
      bytes,
      read,
      length - read,
      position + read
    )
    if (bytesRead === 0) return undefined
    read += bytesRead
  }
  return bytes
}

/**
 * Check that `path` can take a new output of `kind`, and return whether a
 * file there will be replaced. Nothing may be there, or, with `overwrite`,
 * a regular file that a new file replaces. A symlink, even a dangling one,
 * a folder, or anything else is never replaced: `lstat` sees the entry
 * itself. Fails with `output_exists`, naming `shown`.
 */
export async function claimOutput(
  path: string,
  options: { kind: 'file' | 'folder'; overwrite: boolean; shown?: string }
): Promise<boolean> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!entry) return false
  if (options.kind === 'file' && options.overwrite && entry.isFile()) {
    return true
  }
  throw outputExists(options.shown ?? path)
}

/**
 * Publish a staged file or folder at `source` to `destination` on the same
 * filesystem. For a regular file without `overwrite`, uses an atomic hard
 * `link` (`EEXIST` maps to `output_exists`) followed by best-effort unlink of
 * `source`, so concurrent downloads cannot overwrite each other's file. If
 * `link` fails with another error (such as `ENOTSUP` on FAT/exFAT volumes
 * without hard links), falls back to `claimOutput` + `rename`, which surfaces
 * real errors like `ENOENT`, `EACCES`, or `EROFS`. With `overwrite` or for a
 * folder, checks `claimOutput` and renames into place, mapping folder
 * collision errors to `output_exists`.
 */
export async function publishStaged(
  source: string,
  destination: string,
  options: {
    kind: 'file' | 'folder'
    overwrite: boolean
    shown?: string
    /** Injectable link implementation for testing filesystems without hard links. */
    link?: typeof link
  }
): Promise<void> {
  const shown = options.shown ?? destination
  const linkFn = options.link ?? link
  if (options.kind === 'file' && !options.overwrite) {
    let linked = false
    try {
      await linkFn(source, destination)
      linked = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw outputExists(shown)
      }
    }
    if (linked) {
      await rm(source, { force: true }).catch(() => undefined)
      return
    }
  }
  await claimOutput(destination, options)
  try {
    await rename(source, destination)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      code === 'EISDIR' ||
      code === 'ENOTEMPTY' ||
      (options.kind === 'folder' && (code === 'EEXIST' || code === 'ENOTDIR'))
    ) {
      throw outputExists(shown)
    }
    throw error
  }
}
