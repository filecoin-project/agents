import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open,
  rm,
  statfs,
} from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { UnpackSink, UnpackTree } from '@filecoin-project/encryption/car'
import {
  credentialKeyResolver,
  decryptToSink,
  type EnvelopeHeader,
  type KeyResolver,
  readAuthenticatedHeader,
} from '@filecoin-project/encryption/envelope'
import {
  EncryptionError,
  GrantError,
  NotOwnerError,
  ShareLinkError,
} from '@filecoin-project/encryption/errors'
import {
  type ParsedShare,
  shareKeyResolver,
} from '@filecoin-project/encryption/share'
import { CliError } from 'clipact'
import type { Hex } from 'viem'
import { type GetGrants, grantRefused, grantRequired } from '../auth/grants.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import type { StagedDecryption } from './dag.ts'
import { claimOutput, publishStaged } from './files.ts'

/**
 * Decryption for `filecoin get` and envelope prefix authentication for
 * `filecoin share`: the outer DAG's walk streams the bytes of `encrypted.fee`
 * here, and the encryption package decrypts them and unpacks the inner CAR
 * into a staging directory of this run, which is published into place with
 * {@link publishStaged} only once every check, the download's included, has
 * passed.
 *
 * @see ../../../../docs/filecoin/encryption.md#how-get-decrypts
 * @module
 */

/** Key material that opens an encrypted upload: session Grants, or a share link. */
export type DecryptKey =
  | { kind: 'grants'; grants: GetGrants; network: Network }
  | { kind: 'share'; share: ParsedShare; accessKey: Hex }

/** Options for {@link decryptTo}. */
export type DecryptToOptions = {
  /** The bytes of `encrypted.fee`, as the outer DAG's walk checks them. */
  envelope: ReadableStream<Uint8Array>
  /** Session Grants or a parsed share link with its Access key. */
  key: DecryptKey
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
 * Wrap a {@link KeyResolver} to capture the envelope's public `foc/group` and
 * the resolver's original error before FEE flattens it into a `DecryptError`.
 */
function wrapKeyResolver(resolver: KeyResolver): {
  resolveKey: KeyResolver
  state: {
    error?: unknown
    group?: string
  }
} {
  const state: {
    error?: unknown
    group?: string
  } = {}
  const resolveKey: KeyResolver = async (info, keySignal) => {
    const rawGroup = info.appMetadata?.['foc/group']
    if (typeof rawGroup === 'string') state.group = rawGroup
    try {
      return await resolver(info, keySignal)
    } catch (error) {
      state.error = error
      throw error
    }
  }
  return { resolveKey, state }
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
  const { resolveKey, state } = wrapKeyResolver(
    options.key.kind === 'grants'
      ? credentialKeyResolver({ session: options.key.grants.session })
      : shareKeyResolver(options.key.share, options.key.accessKey)
  )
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
    throw decryptFailure(state.error ?? error, {
      key: options.key,
      group: state.group,
      command: 'get',
    })
  }
}

/** Options for {@link verifyEnvelopePrefix}. */
export type VerifyEnvelopePrefixOptions = {
  /** Verified bytes of `encrypted.fee` from the outer DAG walk. */
  envelope: ReadableStream<Uint8Array>
  grants: GetGrants
  network: Network
  /**
   * Drain the rest of `envelope` after chunk 0 authenticates (used when the
   * caller must hash the full piece against a bare PieceCID). When `false`,
   * cancels `envelope` immediately so the HTTP download stops after chunk 0.
   */
  drainRest?: boolean | undefined
  signal?: AbortSignal | undefined
}

/**
 * Read and authenticate the FEE header and first chunk of `envelope` with the
 * session's Grants, returning the authenticated Keysmith piece labels.
 *
 * Authenticating chunk 0's AEAD tag proves that a holder of the upload's key
 * wrote those labels and chunk 0, catching wrong-key, wrong-owner, tampered,
 * and header-only swaps before minting a link. It does not prove an untrusted
 * third-party CID is safe to share, because ciphertext is public and another
 * upload's prefix can be re-wrapped under a new CID.
 */
export async function verifyEnvelopePrefix(
  options: VerifyEnvelopePrefixOptions
): Promise<EnvelopeHeader['labels']> {
  const { signal, drainRest = false } = options
  const { resolveKey, state } = wrapKeyResolver(
    credentialKeyResolver({ session: options.grants.session })
  )
  const source = drainRest ? options.envelope.getReader() : undefined
  const feed = source
    ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await source.read()
          if (next.done) controller.close()
          else controller.enqueue(next.value)
        },
        cancel() {
          // Leave `source` open so the drain loop can finish hashing the piece.
        },
      })
    : options.envelope
  try {
    const header = await readAuthenticatedHeader(feed, resolveKey, { signal })
    if (source) {
      for (;;) {
        signal?.throwIfAborted()
        const next = await source.read()
        if (next.done) break
      }
    }
    return header.labels
  } catch (error) {
    await source?.cancel(error).catch(() => undefined)
    signal?.throwIfAborted()
    throw decryptFailure(state.error ?? error, {
      key: { kind: 'grants', grants: options.grants, network: options.network },
      group: state.group,
      command: 'share',
    })
  } finally {
    source?.releaseLock()
  }
}

/**
 * An {@link UnpackSink} over the file system. `begin` checks the output and
 * the free space, then creates the tree, empty, in a new staging directory
 * beside the output, which only this run uses. Plaintext stays owner-only:
 * directories get mode 0700 and files 0600, preserved when {@link publish}
 * publishes the tree into place with {@link publishStaged}.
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
   * Publish the finished tree into place, and return where it went. Without
   * `--force`, regular files use an atomic hard link so concurrent runs
   * cannot overwrite each other. With `--force`, the rename replaces a
   * regular file atomically. An interrupt before publishing leaves nothing.
   */
  async publish(): Promise<string> {
    try {
      this.#signal?.throwIfAborted()
      await publishStaged(this.#root, this.#output, {
        kind: this.#tree?.kind === 'directory' ? 'folder' : 'file',
        overwrite: this.#overwrite,
        shown: this.#given ?? this.#output,
      })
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

/** `ShareLinkError` codes that mean the link or Access key text is malformed. */
const SHARE_INPUT_CODES: ReadonlySet<string> = new Set([
  'not-a-share-link',
  'access-key-pasted',
  'grant-pasted',
  'share-link-pasted',
  'not-an-access-key',
  'bad-cid',
  'bad-part',
  'bad-viewer-url',
  'incomplete',
])

/**
 * Map a {@link ShareLinkError} to a CLI error whose message never echoes the
 * link, its fragment, or an Access key. Malformed text is `invalid_input`;
 * missing/wrong Access keys, expired Deliveries, format 1 links, and tampered
 * or mismatched shares are `decrypt_failed` with `details.reason`.
 */
export function shareLinkError(
  error: ShareLinkError,
  field?: 'target' | 'accessKey'
): CliError {
  if (SHARE_INPUT_CODES.has(error.code)) {
    const path =
      field ??
      (error.code === 'not-an-access-key' || error.code === 'share-link-pasted'
        ? 'accessKey'
        : 'target')
    return invalidInput(`${error.message}.`, path)
  }
  const next =
    error.code === 'needs-access-key'
      ? [
          {
            by: 'user' as const,
            description:
              'Set FILECOIN_ACCESS_KEY to the Access key (fak1_…) the sender gave you, then run filecoin get again',
          },
        ]
      : error.code === 'wrong-access-key'
        ? [
            {
              by: 'user' as const,
              description:
                field === 'target'
                  ? 'Copy the share link again or ask the sender for a new one'
                  : 'Check FILECOIN_ACCESS_KEY against the Access key (fak1_…) the sender gave you, then run filecoin get again',
            },
          ]
        : error.code === 'share-expired'
          ? [
              {
                by: 'user' as const,
                description: 'Ask the sender for a new share link',
              },
            ]
          : undefined
  return new CliError({
    code: ErrorCodes.decryptFailed,
    message: `Can't decrypt: ${error.message}.`,
    details: { reason: error.code },
    ...(next ? { next } : {}),
  })
}

/**
 * The CLI error for a failed decryption or share check. A sink's own error,
 * such as `output_exists`, passes through. Grants that are missing or expired
 * are `grant_required`; any other refused Grant is `grant_refused`. Share
 * link errors go through {@link shareLinkError}. An upload of another owner
 * or group key, a wrong key, and a broken envelope or inner CAR are
 * `decrypt_failed`, with the encryption package's code as `reason`; its
 * messages never name anything inside the envelope.
 */
export function decryptFailure(
  error: unknown,
  options: {
    key: DecryptKey
    group?: string | undefined
    command: 'get' | 'share'
  }
): unknown {
  const { command } = options
  const verb = command === 'share' ? "Can't share" : "Can't decrypt"
  if (error instanceof CliError) return error
  if (error instanceof Error && error.cause instanceof CliError) {
    return error.cause
  }
  if (error instanceof ShareLinkError) {
    if (command === 'share') {
      return new CliError({
        code: ErrorCodes.decryptFailed,
        message: `${verb}: ${error.message}.`,
        details: { reason: error.code },
      })
    }
    return shareLinkError(
      error,
      options.key.kind === 'share'
        ? options.key.share.accessKey == null
          ? 'accessKey'
          : 'target'
        : undefined
    )
  }
  if (error instanceof GrantError && options.key.kind === 'grants') {
    const { network, grants } = options.key
    const source = grants.source
    if (
      error.code === 'no-grant' ||
      error.code === 'expired' ||
      error.code === 'no-grant-for-group'
    ) {
      return grantRequired(network, error.code, error.message, {
        ...(error.code === 'no-grant-for-group' && options.group != null
          ? { group: options.group }
          : {}),
        source,
        command,
      })
    }
    return grantRefused(error, network, {
      source: source === 'env' ? 'env' : 'login',
    })
  }
  if (error instanceof NotOwnerError) {
    return new CliError({
      code: ErrorCodes.decryptFailed,
      message: `${verb}: ${error.message}.`,
      details: { reason: error.code },
      next: [
        {
          by: 'user',
          description:
            command === 'share'
              ? 'Log in with a session key of the wallet that owns this upload'
              : 'Log in with a session key of the wallet that owns this upload, or ask its owner for a share link',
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
    message: `${verb}: ${error.message}.`,
    details: { reason: error.code },
  })
}
