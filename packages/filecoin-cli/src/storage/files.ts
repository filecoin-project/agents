import { type FileHandle, link, lstat, rename, unlink } from 'node:fs/promises'
import { outputExists } from './get.ts'

/**
 * Write all of `bytes` to `handle`, at `position` when given or at the
 * handle's current position otherwise: `FileHandle.write` may write fewer
 * bytes than given.
 */
export async function writeAll(
  handle: FileHandle,
  bytes: Uint8Array,
  position?: number
): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const { bytesWritten } =
      position === undefined
        ? await handle.write(bytes, offset)
        : await handle.write(
            bytes,
            offset,
            bytes.byteLength - offset,
            position + offset
          )
    if (bytesWritten === 0) throw new Error('A write made no progress.')
    offset += bytesWritten
  }
}

/**
 * Read exactly `length` bytes at `position`, or undefined when the file
 * ends first: `FileHandle.read` may read fewer bytes than asked. When
 * `target` is given, writes into it starting at `targetOffset`.
 */
export async function readFully(
  handle: FileHandle,
  position: number,
  length: number,
  target?: Uint8Array,
  targetOffset = 0
): Promise<Uint8Array | undefined> {
  const bytes = target ?? new Uint8Array(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(
      bytes,
      targetOffset + read,
      length - read,
      position + read
    )
    if (bytesRead === 0) return undefined
    read += bytesRead
  }
  return bytes
}

/**
 * Check that `path` does not exist. `lstat` sees every entry, including a
 * dangling symlink. Fails with `output_exists`, naming `shown` (or `path`).
 */
export async function claimOutput(path: string, shown?: string): Promise<void> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!entry) return
  throw outputExists(shown ?? path)
}

/**
 * Publish a staged file or folder at `source` to `destination` on the same
 * filesystem without replacing an existing entry. For a regular file, uses an
 * atomic hard `link` (`EEXIST` maps to `output_exists`) followed by
 * best-effort `unlink` of `source`, so concurrent downloads cannot overwrite
 * each other's file. If `link` fails with another error (such as `ENOTSUP` on
 * FAT/exFAT volumes without hard links), falls back to {@link claimOutput} and
 * `rename`, which surfaces real errors like `ENOENT`, `EACCES`, or `EROFS`.
 * For a folder, checks {@link claimOutput} before `rename` (because POSIX
 * `rename` replaces an empty directory) and maps collision errors to
 * `output_exists`.
 */
export async function publishStaged(
  source: string,
  destination: string,
  options: {
    kind: 'file' | 'folder'
    shown?: string
    /** Injectable link implementation for testing filesystems without hard links. */
    link?: typeof link
  }
): Promise<void> {
  const shown = options.shown ?? destination
  const linkFn = options.link ?? link
  if (options.kind === 'file') {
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
      await unlink(source).catch(() => undefined)
      return
    }
  }
  await claimOutput(destination, shown)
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
