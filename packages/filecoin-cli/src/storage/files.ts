import {
  type FileHandle,
  link,
  lstat,
  open,
  rename,
  unlink,
} from 'node:fs/promises'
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
 * Bounded LRU pool of read-only {@link FileHandle}s so multi-chunk reads from
 * the same file avoid repeated `open`/`close` syscalls without exceeding OS
 * file descriptor limits. Active reads are reference-counted so an eviction
 * never closes a handle while a read is in flight.
 */
export class ReadHandlePool {
  readonly #maxHandles: number
  readonly #entries = new Map<
    string,
    { handle: Promise<FileHandle>; active: number; closing: boolean }
  >()
  #closed = false

  constructor(maxHandles = 32) {
    this.#maxHandles = maxHandles
  }

  /**
   * Run `fn` with an open read-only {@link FileHandle} for `path`, reusing a
   * cached handle when available.
   */
  async withHandle<T>(
    path: string,
    fn: (handle: FileHandle) => Promise<T>,
    onOpenError?: (error: unknown) => Error
  ): Promise<T> {
    if (this.#closed) {
      throw new Error('ReadHandlePool is closed.')
    }
    let entry = this.#entries.get(path)
    if (entry && !entry.closing) {
      // Refresh LRU position.
      this.#entries.delete(path)
      this.#entries.set(path, entry)
      entry.active++
    } else {
      const handlePromise = open(path, 'r')
      handlePromise.catch(() => undefined)
      entry = { handle: handlePromise, active: 1, closing: false }
      this.#entries.set(path, entry)
      this.#evict()
    }
    let handle: FileHandle
    try {
      handle = await entry.handle
    } catch (error) {
      entry.active--
      if (this.#entries.get(path) === entry) {
        this.#entries.delete(path)
      }
      throw onOpenError ? onOpenError(error) : error
    }
    try {
      return await fn(handle)
    } finally {
      entry.active--
      if (entry.closing && entry.active === 0) {
        handle.close().catch(() => undefined)
      }
    }
  }

  #evict(): void {
    if (this.#entries.size <= this.#maxHandles) return
    for (const [key, candidate] of this.#entries) {
      if (candidate.active === 0) {
        this.#entries.delete(key)
        candidate.closing = true
        candidate.handle.then((h) => h.close()).catch(() => undefined)
        if (this.#entries.size <= this.#maxHandles) return
      }
    }
  }

  /** Close every cached handle once any in-flight reads finish. */
  async closeAll(): Promise<void> {
    this.#closed = true
    const entries = [...this.#entries.values()]
    this.#entries.clear()
    await Promise.all(
      entries.map(async (entry) => {
        entry.closing = true
        if (entry.active > 0) return
        try {
          const handle = await entry.handle
          await handle.close()
        } catch {
          // Handle failed to open or already closed.
        }
      })
    )
  }
}

/**
 * Stream a file as standalone exact-sized `Uint8Array` chunks through a Web
 * `ReadableStream`, avoiding Node `fs.ReadStream` overhead and enabling
 * zero-copy chunking in `@filecoin-project/unixfs`.
 */
export function openFileStream(
  path: string,
  chunkSize: number,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const size = Math.max(chunkSize, 1)
  let handle: FileHandle | undefined
  let closed = false
  let eof = false

  const closeHandle = async (): Promise<void> => {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', onAbort)
    const h = handle
    handle = undefined
    await h?.close().catch(() => undefined)
  }

  const onAbort = (): void => {
    closeHandle().catch(() => undefined)
  }
  if (signal && !signal.aborted) {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (signal?.aborted) {
            await closeHandle()
            controller.error(signal.reason)
            return
          }
          if (eof) {
            await closeHandle()
            controller.close()
            return
          }
          if (!handle) {
            handle = await open(path, 'r')
            if (closed || signal?.aborted) {
              await closeHandle()
              if (signal?.aborted) controller.error(signal.reason)
              return
            }
          }
          const buf = new Uint8Array(size)
          let filled = 0
          while (filled < size) {
            const { bytesRead } = await handle.read(
              buf,
              filled,
              size - filled,
              null
            )
            if (bytesRead === 0) {
              eof = true
              break
            }
            filled += bytesRead
          }
          if (filled === 0) {
            await closeHandle()
            controller.close()
            return
          }
          if (eof) {
            await closeHandle()
          }
          controller.enqueue(filled === size ? buf : buf.slice(0, filled))
        } catch (error) {
          await closeHandle()
          controller.error(signal?.aborted ? signal.reason : error)
        }
      },
      async cancel() {
        await closeHandle()
      },
    },
    { highWaterMark: 4 }
  )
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
