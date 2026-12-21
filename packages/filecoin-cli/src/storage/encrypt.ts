import { lstat, mkdir, open, rm, statfs } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import {
  type InnerCarInput,
  type InnerCarPlan,
  type InputSource,
  planInnerCar,
} from '@filecoin-project/encryption/car'
import {
  ENCRYPTED_FILE_NAME,
  type SessionCredentials as EncryptionSession,
  encryptPlan,
  wrapOverhead,
} from '@filecoin-project/encryption/envelope'
import {
  EncryptionError,
  GrantError,
  InputError,
} from '@filecoin-project/encryption/errors'
import type { DataSetInfo } from '@filecoin-project/encryption/group-key'
import { UNIXFS_V1_2025_CHUNK_SIZE } from '@filecoin-project/unixfs'
import { SIZE_CONSTANTS } from '@filoz/synapse-core/utils'
import { CliError } from 'clipact'
import { grantRefused, grantRequired } from '../auth/grants.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import { type DfsCar, type PackOptions, planFileFromStream } from './dfs-car.ts'
import { openFileStream, ReadHandlePool, writeAll } from './files.ts'
import { listEntries } from './pack.ts'

/**
 * `put --encrypt`: walk the input with the same rules as a plain put, plan
 * the inner CAR with `planInnerCar`, and stage `encrypted.fee` with
 * `encryptPlan`. No error, progress event, or saved record names anything
 * inside the input: entries are counted, and the encryption package names
 * them by position only.
 *
 * @see ../../../../docs/filecoin/encryption.md#what-the-cli-has-to-match
 * @module
 */

/**
 * The largest encrypted upload, in bytes: the largest piece a plain `put`
 * accepts (`SIZE_CONSTANTS.MAX_UPLOAD_SIZE`, 63.5 GiB), budgeted for the outer
 * CAR of `encrypted.fee` with `wrapOverhead` (matching filecoin-pin).
 * `put --encrypt` stages the whole envelope on disk after checking free space.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/master/packages/synapse-core/src/utils/constants.ts
 */
export const MAX_ENCRYPTED_BYTES = SIZE_CONSTANTS.MAX_UPLOAD_SIZE

/** A file or folder checked for `put --encrypt`. */
export type EncryptedSource = {
  /** Absolute path of the input. Kept in memory only, never saved. */
  root: string
  kind: 'file' | 'folder'
  /** What `planInnerCar` packs, under the input's own name. */
  input: InnerCarInput
  /** Files in the input; 1 for a file. */
  files: number
}

/**
 * Check the input of `put --encrypt`. The wrapper's one entry is named
 * `basename(resolve(path))`, so `.` and `..` work, and `--name` never
 * reaches the ciphertext. A folder is walked with `listEntries`, as a plain
 * put walks it, but its errors count entries instead of naming them.
 */
export async function inspectEncrypted(
  path: string,
  options: {
    includeHidden?: boolean | undefined
    signal?: AbortSignal | undefined
  } = {}
): Promise<EncryptedSource> {
  options.signal?.throwIfAborted()
  const root = resolve(path)
  const stats = await lstat(root).catch(() => undefined)
  if (stats?.isSymbolicLink()) {
    throw invalidInput(
      "Can't encrypt: the input is a symlink; pass the path it points to.",
      'path'
    )
  }
  if (!stats || !(stats.isFile() || stats.isDirectory())) {
    throw invalidInput(
      "Can't encrypt: the input is not a file or folder.",
      'path'
    )
  }
  const name = basename(root)
  const what = stats.isDirectory() ? 'folder' : 'file'
  if (name.includes('\\')) {
    throw invalidInput(
      `Can't encrypt: the ${what} name you passed contains "\\"; rename it.`,
      'path'
    )
  }
  if (name === '') {
    throw invalidInput(
      "Can't encrypt the root folder: pass a folder inside it.",
      'path'
    )
  }
  if (stats.isFile()) {
    return {
      root,
      kind: 'file',
      input: { type: 'file', name, size: stats.size },
      files: 1,
    }
  }
  const { files, directories } = await listEntries(root, {
    includeHidden: options.includeHidden,
    hideNames: true,
    signal: options.signal,
  })
  return {
    root,
    kind: 'folder',
    input: {
      type: 'directory',
      name,
      entries: [
        ...directories.map((dir) => ({
          type: 'directory' as const,
          path: dir,
        })),
        ...files.map((file) => ({
          type: 'file' as const,
          path: file.path,
          size: file.size,
        })),
      ],
    },
    files: files.length,
  }
}

/**
 * Read an input's bytes for `planInnerCar` and `emitInnerCar`. Paths are
 * the walk's, relative to the folder, or `''` for a single file.
 */
function sourceOf(
  source: EncryptedSource,
  stop?: AbortSignal,
  pool?: ReadHandlePool
): InputSource {
  const at = (path: string): string =>
    source.kind === 'file' ? source.root : join(source.root, ...path.split('/'))
  const sizes = new Map<string, number>()
  if (source.input.type === 'file') {
    sizes.set('', source.input.size)
  } else {
    for (const entry of source.input.entries) {
      if (entry.type === 'file') sizes.set(entry.path, entry.size)
    }
  }
  const highWaterMarkFor = (path: string): number => {
    const size = sizes.get(path)
    if (size === undefined) return UNIXFS_V1_2025_CHUNK_SIZE
    return Math.min(Math.max(size, 1), UNIXFS_V1_2025_CHUNK_SIZE)
  }
  const readRangeInto = async (
    handle: Awaited<ReturnType<typeof open>>,
    offset: number,
    target: Uint8Array,
    targetOffset: number,
    length: number
  ): Promise<number> => {
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(
        target,
        targetOffset + filled,
        length - filled,
        offset + filled
      )
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return filled
  }
  const readInto = async (
    path: string,
    offset: number,
    target: Uint8Array,
    targetOffset: number,
    length: number
  ): Promise<number> => {
    stop?.throwIfAborted()
    const filePath = at(path)
    if (pool) {
      return await pool.withHandle(filePath, (handle) =>
        readRangeInto(handle, offset, target, targetOffset, length)
      )
    }
    const handle = await open(filePath, 'r')
    try {
      return await readRangeInto(handle, offset, target, targetOffset, length)
    } finally {
      await handle.close()
    }
  }
  return {
    concurrentReads: true,
    // The package stops a read with its own signal; `stop` is the command's,
    // so cancelling the put stops the read too.
    stream: (path, { signal }) =>
      openFileStream(
        at(path),
        highWaterMarkFor(path),
        stop ? AbortSignal.any([signal, stop]) : signal
      ),
    async read(path, offset, length) {
      const buffer = new Uint8Array(length)
      const filled = await readInto(path, offset, buffer, 0, length)
      return filled === length ? buffer : buffer.subarray(0, filled)
    },
    readInto,
  }
}

/**
 * A `source_changed` error for an encrypted put whose input or staged
 * `encrypted.fee` changed.
 */
export function changedEncrypted(
  message: string,
  description = 'Run the same filecoin put --encrypt again once the input stops changing'
): CliError {
  return new CliError({
    code: ErrorCodes.sourceChanged,
    message,
    next: [{ by: 'agent', description }],
  })
}

/**
 * An error from planning, encrypting, or staging, as one that names nothing
 * inside the input. The encryption package's own messages name entries by
 * position only. Any other error, such as a file that went away, becomes its
 * code, because Node.js puts the path in the message.
 */
function encryptionFailure(error: unknown, network: Network): unknown {
  if (error instanceof CliError) return error
  if (error instanceof GrantError) {
    if (
      error.code === 'no-grant-for-group' ||
      error.code === 'ambiguous-group' ||
      error.code === 'no-grant' ||
      error.code === 'expired'
    ) {
      return grantRequired(network, error.code, error.message)
    }
    return grantRefused(error, network)
  }
  if (error instanceof InputError) {
    if (error.code === 'changed') return changedEncrypted(`${error.message}.`)
    return invalidInput(`Can't encrypt: ${error.message}.`, 'path')
  }
  if (error instanceof EncryptionError) {
    return invalidInput(`Can't encrypt: ${error.message}.`)
  }
  if (error instanceof Error && error.name === 'AbortError') return error
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : 'unknown'
  return changedEncrypted(
    `Can't encrypt: the input can't be read (${code}). Names are hidden for encrypted uploads.`
  )
}

/**
 * Map a filesystem error while writing the staged `encrypted.fee` so disk
 * space and staging write failures are never misreported as unreadable input.
 */
function stagingWriteFailure(error: unknown): CliError {
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : 'unknown'
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return invalidInput(
      `Not enough free disk space to stage the encrypted upload (${code}). Free some space and run put again.`,
      'path'
    )
  }
  return invalidInput(
    `Can't stage the encrypted upload (${code}). Check the state folder and run put again.`
  )
}

/** Run a staging filesystem operation, mapping errors to {@link stagingWriteFailure}. */
async function stagingFs<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (error) {
    if (error instanceof CliError) throw error
    throw stagingWriteFailure(error)
  }
}

/** Options for {@link planEncrypted}. */
export type PlanEncryptedOptions = {
  /** Stops reading the input. */
  signal?: AbortSignal | undefined
}

/** How many files `planEncrypted` hashes concurrently in pass 1. */
const PLAN_FILE_CONCURRENCY = 16

/**
 * Pass 1: plan the inner CAR. Input whose encrypted upload could pass
 * {@link MAX_ENCRYPTED_BYTES} is refused before any hashing when the files
 * plus `wrapOverhead` pass it, and otherwise once the plan is measured.
 */
export async function planEncrypted(
  source: EncryptedSource,
  group: string | undefined,
  network: Network,
  options: PlanEncryptedOptions = {}
): Promise<InnerCarPlan> {
  const { signal } = options
  try {
    return await planInnerCar(source.input, sourceOf(source, signal), {
      maxBytes: MAX_ENCRYPTED_BYTES,
      overhead: (carBytes) => wrapOverhead(carBytes, group),
      fileConcurrency: PLAN_FILE_CONCURRENCY,
    })
  } catch (error) {
    // The package reports a read the signal stopped as unreadable input.
    signal?.throwIfAborted()
    throw encryptionFailure(error, network)
  }
}

/**
 * The most bytes the staged `encrypted.fee` and its outer CAR take for a
 * plan: the inner CAR and `wrapOverhead`.
 */
export function encryptedSize(
  plan: InnerCarPlan,
  group: string | undefined
): number {
  return plan.contentLength + wrapOverhead(plan.contentLength, group)
}

/** Options for {@link stageEncrypted}. */
export type StageOptions = {
  source: EncryptedSource
  plan: InnerCarPlan
  /** The operation's staging directory, created here with mode 0700. */
  dir: string
  /** The session key and its Grants. */
  credentials: EncryptionSession
  /** The payer's data sets, which the Grant's group key must agree with. */
  dataSets: readonly DataSetInfo[]
  /** The group to write under; undefined for the Grant's own. */
  group: string | undefined
  network: Network
  /**
   * When set, plan the outer UnixFS CAR of `encrypted.fee` while staging it so
   * the initial upload skips re-reading the staged file from disk.
   */
  planOuter?: PackOptions | undefined
  signal?: AbortSignal | undefined
}

/** A staged `encrypted.fee`. */
export type StagedEnvelope = {
  /** Path of `encrypted.fee`, mode 0600. */
  path: string
  /** The group the envelope is written under (`foc/group`). */
  group: string | undefined
  /** `foc/enc`, `foc/gkid`, and `foc/kc` for both copies' data sets. */
  dataSetMetadata: Record<string, string>
  /** Pre-planned outer CAR when `StageOptions.planOuter` was provided. */
  car?: DfsCar | undefined
}

/** Target batch size for pipelined writes and outer CAR chunking (1 MiB). */
const STAGE_BATCH_BYTES = UNIXFS_V1_2025_CHUNK_SIZE

/**
 * Pass 2: encrypt the planned inner CAR under a fresh piece key and write
 * `encrypted.fee` to `dir`, after checking with `statfs` that the disk has
 * room for it. Encryption draws a fresh salt each time, so the staged file
 * is what a resume uploads. On any failure the directory is removed.
 *
 * @see https://nodejs.org/api/fs.html#fspromisesstatfspath-options
 */
export async function stageEncrypted(
  options: StageOptions
): Promise<StagedEnvelope> {
  const { dir, plan, group, network, signal } = options
  try {
    const path = join(dir, ENCRYPTED_FILE_NAME)
    const needed = encryptedSize(plan, group)
    const handle = await stagingFs(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const disk = await statfs(dir)
      const free = Number(disk.bavail) * Number(disk.bsize)
      if (free < needed) {
        throw invalidInput(
          `Not enough free disk space to stage the encrypted upload: it needs up to ${needed} bytes, and ${free} are free. Free some space and run put again.`,
          'path'
        )
      }
      // Open the staging file before deriving the piece key so an open failure
      // never leaves an uncancelled envelope stream holding key bytes.
      // `wx`: a staging directory is new, so an existing file is not ours.
      return open(path, 'wx', 0o600)
    })
    const pool = new ReadHandlePool()
    let outerWriter: WritableStreamDefaultWriter<Uint8Array> | undefined
    let outerPlan: Promise<DfsCar> | undefined
    let outerError: { value: unknown } | undefined
    let abortingOuter = false
    try {
      if (options.planOuter) {
        const { readable, writable } = new TransformStream<
          Uint8Array,
          Uint8Array
        >(undefined, { highWaterMark: 4 }, { highWaterMark: 0 })
        outerWriter = writable.getWriter()
        outerPlan = planFileFromStream(path, readable, {
          ...options.planOuter,
          ...(signal ? { signal } : {}),
        })
        outerPlan.catch((error: unknown) => {
          if (!abortingOuter) outerError = { value: error }
        })
      }
      const encryption = await encryptPlan(
        plan,
        sourceOf(options.source, signal, pool),
        {
          credentials: { session: options.credentials },
          dataSets: options.dataSets,
          group,
        }
      )

      // Coalesce encrypted chunks into 1 MiB slabs so disk writes and outer CAR
      // planning overlap with encryption under bounded backpressure.
      let slab = new Uint8Array(STAGE_BATCH_BYTES)
      let filled = 0
      let pendingWrite: Promise<void> = Promise.resolve()
      let pendingOuter: Promise<void> = Promise.resolve()

      const dispatch = (bytes: Uint8Array): void => {
        if (outerWriter) {
          const writer = outerWriter
          pendingOuter = writer.write(bytes)
          pendingOuter.catch(() => undefined)
        }
        const prev = pendingWrite
        pendingWrite = prev.then(() => stagingFs(() => writeAll(handle, bytes)))
        pendingWrite.catch(() => undefined)
      }

      for await (const chunk of encryption.envelope) {
        signal?.throwIfAborted()
        let pos = 0
        while (pos < chunk.length) {
          const take = Math.min(STAGE_BATCH_BYTES - filled, chunk.length - pos)
          slab.set(chunk.subarray(pos, pos + take), filled)
          filled += take
          pos += take
          if (filled === STAGE_BATCH_BYTES) {
            // Backpressure: wait for the previous write and outer-stream slot before queueing another.
            await Promise.all([pendingWrite, pendingOuter])
            dispatch(slab)
            slab = new Uint8Array(STAGE_BATCH_BYTES)
            filled = 0
          }
        }
      }
      if (filled > 0) {
        await Promise.all([pendingWrite, pendingOuter])
        dispatch(new Uint8Array(slab.subarray(0, filled)))
      }
      await Promise.all([pendingWrite, pendingOuter])
      if (outerWriter) {
        const writer = outerWriter
        outerWriter = undefined
        await writer.close()
      }
      const [car] = await Promise.all([
        outerPlan,
        stagingFs(async () => {
          await handle.sync()
          await handle.close()
        }),
      ])
      return {
        path,
        group: encryption.labels['foc/group'],
        dataSetMetadata: encryption.dataSetMetadata,
        ...(car ? { car } : {}),
      }
    } catch (error) {
      abortingOuter = true
      if (outerWriter) {
        await outerWriter.abort(error).catch(() => undefined)
      }
      await outerPlan?.catch(() => undefined)
      if (outerError !== undefined) throw outerError.value
      throw error
    } finally {
      await pool.closeAll()
      await handle.close().catch(() => undefined)
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    signal?.throwIfAborted()
    throw encryptionFailure(error, network)
  }
}
