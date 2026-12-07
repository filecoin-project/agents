import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  statfs,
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
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import type { StagedDecryption } from './dag.ts'
import { claimOutput } from './files.ts'

/**
 * Decryption for `filecoin get`: the outer DAG's walk streams the bytes of
 * `encrypted.fee` here, and the encryption package decrypts them and unpacks
 * the inner CAR into a staging directory of this run, which is renamed into
 * place only once every check, the download's included, has passed.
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
 * Decrypt an envelope into a staged output: a file, or a folder with its
 * tree. It resolves once FEE has checked the last chunk and the inner CAR
 * has delivered every block its nodes name; the caller publishes the output
 * once the download has ended cleanly too. On any failure the staged output
 * is removed.
 */
export async function decryptTo(
  options: DecryptToOptions
): Promise<StagedDecryption> {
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
  const sink = new PartialOutput(options.output, options.overwrite, signal)
  try {
    const result = await decryptToSink(options.envelope, resolveKey, sink, {
      signal,
      windows: process.platform === 'win32',
    })
    await sink.finish()
    return {
      publish: async () => ({
        kind: result.kind === 'directory' ? 'folder' : 'file',
        output: await sink.publish(),
        size: result.bytes,
        files: result.files,
      }),
      discard: () => sink.discard(),
    }
  } catch (error) {
    await sink.discard()
    signal?.throwIfAborted()
    throw decryptFailure(keyError ?? error, options)
  }
}

/**
 * An {@link UnpackSink} over the file system. `begin` checks the output and
 * the free space, then creates the tree, empty, in a new staging directory
 * beside the output, which only this run uses. Plaintext stays owner-only:
 * directories get mode 0700 and files 0600, and the rename keeps them.
 * {@link publish} renames the tree into place.
 */
class PartialOutput implements UnpackSink {
  readonly #given: string | undefined
  readonly #overwrite: boolean
  readonly #signal: AbortSignal | undefined
  #tree: UnpackTree | undefined
  #output = ''
  /** The staging directory, from `mkdtemp`. */
  #staging = ''
  /** The tree inside it. */
  #root = ''
  /** The file the last write went to, kept open for the next one. */
  #open: { path: string; handle: FileHandle } | undefined

  constructor(
    output: string | undefined,
    overwrite: boolean,
    signal: AbortSignal | undefined
  ) {
    this.#given = output
    this.#overwrite = overwrite
    this.#signal = signal
  }

  /**
   * Check the output and the free space, then create the tree, empty. An
   * interrupt stops it between steps.
   */
  async begin(tree: UnpackTree): Promise<void> {
    const signal = this.#signal
    const output = resolve(this.#given ?? tree.name)
    await this.#claim(output, tree.kind)
    this.#tree = tree
    this.#output = output
    await mkdir(dirname(output), { recursive: true })
    signal?.throwIfAborted()
    const disk = await statfs(dirname(output))
    const free = Number(disk.bavail) * Number(disk.bsize)
    if (free < tree.bytes) {
      throw invalidInput(
        `Not enough free disk space for the decrypted upload: it needs ${tree.bytes} bytes, and ${free} are free. Free some space, or pass --output on another disk.`,
        'output'
      )
    }
    // Beside the output, so the rename stays on one file system.
    this.#staging = await mkdtemp(join(dirname(output), '.filecoin-partial-'))
    this.#root = join(this.#staging, 'entry')
    if (tree.kind === 'directory') {
      await mkdir(this.#root, { mode: 0o700 })
      for (const dir of tree.dirs) {
        signal?.throwIfAborted()
        await mkdir(this.#path(dir), { recursive: true, mode: 0o700 })
      }
    }
    for (const file of tree.files) {
      signal?.throwIfAborted()
      await (await open(this.#path(file.path), 'wx', 0o600)).close()
    }
  }

  /**
   * Check that `output` can take a tree of `kind`: nothing there, or with
   * `--force` a regular file that a file replaces. A symlink is never
   * followed or replaced.
   */
  async #claim(output: string, kind: UnpackTree['kind']): Promise<void> {
    await claimOutput(output, {
      kind: kind === 'directory' ? 'folder' : 'file',
      overwrite: this.#overwrite,
      shown: this.#given ?? output,
    })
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

  /** Close the last file written: the tree is complete. */
  async finish(): Promise<void> {
    await this.#close()
  }

  /**
   * Rename the finished tree into place, and return where it went. The
   * output is checked again, since the download may have taken a while. A
   * file is replaced by the rename itself, so a failed rename keeps it. An
   * interrupt before the rename publishes nothing.
   */
  async publish(): Promise<string> {
    try {
      await this.#claim(this.#output, this.#tree?.kind ?? 'file')
      this.#signal?.throwIfAborted()
      await rename(this.#root, this.#output)
      await rm(this.#staging, { recursive: true, force: true })
      return this.#output
    } catch (error) {
      await this.discard()
      throw error
    }
  }

  /** Remove the staging directory, if `begin` made one. */
  async discard(): Promise<void> {
    await this.#close().catch(() => undefined)
    if (this.#staging) {
      await rm(this.#staging, { recursive: true, force: true })
    }
  }

  async #close(): Promise<void> {
    const open = this.#open
    this.#open = undefined
    await open?.handle.close()
  }

  /**
   * The staged path of a tree path: the entry itself, or a path inside it.
   * The encryption package refuses unsafe names before `begin`; this checks
   * again that no path leaves the staged tree.
   */
  #path(path: string): string {
    const name = this.#tree?.name ?? ''
    if (path === name) return this.#root
    const inside = join(this.#root, path.slice(name.length + 1))
    if (!path.startsWith(`${name}/`) || !inside.startsWith(this.#root + sep)) {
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
function decryptFailure(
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
