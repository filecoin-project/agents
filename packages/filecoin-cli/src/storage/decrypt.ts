import {
  type FileHandle,
  mkdir,
  open,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { UnpackSink, UnpackTree } from '@filecoin-project/encryption/car'
import {
  credentialKeyResolver,
  decryptToSink,
  type KeyResolver,
} from '@filecoin-project/encryption/envelope'
import {
  EncryptionError,
  GrantError,
  NotOwnerError,
} from '@filecoin-project/encryption/errors'
import { CliError } from 'clipact'
import { type GetGrants, grantRefused, grantRequired } from '../auth/grants.ts'
import { ErrorCodes } from '../errors.ts'
import type { Network } from '../network.ts'
import type { Decrypted } from './dag.ts'
import { outputExists } from './get.ts'

/**
 * Decryption for `filecoin get`: the outer DAG's walk streams the bytes of
 * `encrypted.fee` here, and the encryption package decrypts them and unpacks
 * the inner CAR into `<output>.filecoin-partial`, which is renamed into place
 * only once every check has passed.
 *
 * @see ../../../../docs/filecoin/encryption.md#how-get-decrypts
 * @module
 */

/** Options for {@link decryptTo}. */
export type DecryptToOptions = {
  /** The bytes of `encrypted.fee`, as the outer DAG's walk checks them. */
  envelope: ReadableStream<Uint8Array>
  /** The session key and Grants to decrypt with. */
  grants: GetGrants
  network: Network
  /**
   * The file or directory to write. Undefined writes `./<name>`, the name
   * the input had when it was encrypted, which only the decryption reveals.
   */
  output?: string | undefined
  /** Replace an existing file; a directory is never replaced. */
  overwrite: boolean
  signal?: AbortSignal | undefined
}

/**
 * Decrypt an envelope into its output: a file, or a folder with its tree.
 * Nothing reaches the output path until FEE has checked the last chunk and
 * the inner CAR has delivered every block its nodes name. On any failure the
 * partial output is removed.
 */
export async function decryptTo(options: DecryptToOptions): Promise<Decrypted> {
  const { signal } = options
  // The resolver's own error, before the encryption package flattens it
  // into a DecryptError with the same code.
  let keyError: unknown
  const resolver = credentialKeyResolver({ session: options.grants.session })
  const resolveKey: KeyResolver = async (info, keySignal) => {
    try {
      return await resolver(info, keySignal)
    } catch (error) {
      keyError = error
      throw error
    }
  }
  const sink = new PartialOutput(options.output, options.overwrite)
  try {
    const result = await decryptToSink(options.envelope, resolveKey, sink, {
      signal,
      windows: process.platform === 'win32',
    })
    const output = await sink.publish()
    return {
      kind: result.kind === 'directory' ? 'folder' : 'file',
      output,
      size: result.bytes,
      files: result.files,
    }
  } catch (error) {
    await sink.discard()
    signal?.throwIfAborted()
    throw decryptFailure(keyError ?? error, options)
  }
}

/**
 * An {@link UnpackSink} over the file system: the tree goes into
 * `<output>.filecoin-partial`, created whole in `begin`, and {@link publish}
 * renames it into place.
 */
class PartialOutput implements UnpackSink {
  readonly #given: string | undefined
  readonly #overwrite: boolean
  #tree: UnpackTree | undefined
  #output = ''
  #tmp = ''
  #replace = false
  /** The file the last write went to, kept open for the next one. */
  #open: { path: string; handle: FileHandle } | undefined

  constructor(output: string | undefined, overwrite: boolean) {
    this.#given = output
    this.#overwrite = overwrite
  }

  /** Check the output, then create the tree, empty, under the partial path. */
  async begin(tree: UnpackTree): Promise<void> {
    const output = resolve(this.#given ?? tree.name)
    const existing = await stat(output).catch(() => undefined)
    if (existing) {
      if (!(tree.kind === 'file' && this.#overwrite && existing.isFile())) {
        throw outputExists(this.#given ?? output)
      }
      this.#replace = true
    }
    this.#tree = tree
    this.#output = output
    this.#tmp = `${output}.filecoin-partial`
    await rm(this.#tmp, { recursive: true, force: true })
    await mkdir(dirname(output), { recursive: true })
    if (tree.kind === 'directory') {
      await mkdir(this.#tmp)
      for (const dir of tree.dirs) {
        await mkdir(this.#path(dir), { recursive: true })
      }
    }
    for (const file of tree.files) {
      await (await open(this.#path(file.path), 'wx')).close()
    }
  }

  /** Write one checked leaf at its offset. */
  async write(path: string, offset: number, bytes: Uint8Array): Promise<void> {
    if (this.#open?.path !== path) {
      await this.#close()
      this.#open = { path, handle: await open(this.#path(path), 'r+') }
    }
    const { handle } = this.#open
    let done = 0
    while (done < bytes.length) {
      const { bytesWritten } = await handle.write(
        bytes,
        done,
        bytes.length - done,
        offset + done
      )
      if (bytesWritten === 0) throw new Error('A write made no progress.')
      done += bytesWritten
    }
  }

  /** Rename the finished tree into place, and return where it went. */
  async publish(): Promise<string> {
    await this.#close()
    if (this.#replace) await rm(this.#output, { force: true })
    await rename(this.#tmp, this.#output)
    return this.#output
  }

  /** Remove the partial tree, if `begin` made one. */
  async discard(): Promise<void> {
    await this.#close().catch(() => undefined)
    if (this.#tmp) await rm(this.#tmp, { recursive: true, force: true })
  }

  async #close(): Promise<void> {
    const open = this.#open
    this.#open = undefined
    await open?.handle.close()
  }

  /**
   * The partial path of a tree path: the entry itself, or a path inside it.
   * The encryption package refuses unsafe names before `begin`; this checks
   * again that no path leaves the partial tree.
   */
  #path(path: string): string {
    const name = this.#tree?.name ?? ''
    if (path === name) return this.#tmp
    const inside = join(this.#tmp, path.slice(name.length + 1))
    if (!path.startsWith(`${name}/`) || !inside.startsWith(this.#tmp + sep)) {
      throw new CliError({
        code: ErrorCodes.unsafePath,
        message: 'Refusing an entry outside the decrypted output.',
      })
    }
    return inside
  }
}

/**
 * The CLI error for a failed decryption. A sink's own error, such as
 * `output_exists`, passes through. Grants that are missing or expired are
 * `grant_required`; any other refused Grant is `grant_refused`. An upload of
 * another owner or group key, a wrong key, and a broken envelope or inner
 * CAR are `decrypt_failed`, with the encryption package's code as `reason`;
 * its messages never name anything inside the envelope.
 */
export function decryptFailure(
  error: unknown,
  options: { grants: GetGrants; network: Network }
): unknown {
  const { network } = options
  const source = options.grants.source
  if (error instanceof CliError) return error
  if (error instanceof Error && error.cause instanceof CliError) {
    return error.cause
  }
  if (error instanceof GrantError) {
    if (
      error.code === 'no-grant' ||
      error.code === 'expired' ||
      error.code === 'no-grant-for-group'
    ) {
      return grantRequired(network, error.code, error.message, {
        source,
        command: 'get',
      })
    }
    return grantRefused(error, network, {
      source: source === 'env' ? 'env' : 'login',
    })
  }
  if (error instanceof NotOwnerError) {
    return new CliError({
      code: ErrorCodes.decryptFailed,
      message: `Can't decrypt: ${error.message}.`,
      details: { reason: error.code },
      next: [
        {
          by: 'user',
          description:
            'Log in with a session key of the wallet that owns this upload, or ask its owner for a share link',
        },
      ],
    })
  }
  if (!(error instanceof EncryptionError)) return error
  if (error.code === 'unsafe-name') {
    return new CliError({
      code: ErrorCodes.unsafePath,
      message: `${error.message}.`,
    })
  }
  return new CliError({
    code: ErrorCodes.decryptFailed,
    message: `Can't decrypt: ${error.message}.`,
    details: { reason: error.code },
  })
}
