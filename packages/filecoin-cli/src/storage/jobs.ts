import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ENCRYPTED_FILE_NAME,
  type SessionCredentials as EncryptionSession,
} from '@filecoin-project/encryption/envelope'
import * as Piece from '@filoz/synapse-core/piece'
import type { Commit } from '@filoz/synapse-core/sp'
import { type MetadataObject, SIZE_CONSTANTS } from '@filoz/synapse-core/utils'
import { CliError, isCliError } from 'clipact'
import type { Address, Hex } from 'viem'
import {
  ErrorCodes,
  invalidInput,
  notFound,
  operationError,
  sourceChanged,
} from '../errors.ts'
import type { Network } from '../network.ts'
import { APPLICATION_SOURCE } from '../source.ts'
import { transaction } from '../state/db.ts'
import { createId } from '../state/ids.ts'
import {
  acquireOperation,
  type Checkpoint,
  createOperation,
  getOperation,
  isAlive,
  type LegacyCommit,
  type Operation,
  type Removal,
  releaseOperation,
  type StorageFormat,
  updateOperation,
} from '../state/operations.ts'
import {
  type Copy,
  getResource,
  type Resource,
  saveResource,
} from '../state/resources.ts'
import { type DfsCar, planDirectory, planFile } from './dfs-car.ts'
import {
  encryptedSize,
  inspectEncrypted,
  planEncrypted,
  STAGING_PID_FILE,
  stageEncrypted,
} from './encrypt.ts'
import { listEntries } from './pack.ts'
import {
  type CopyFailure,
  copyReport,
  planSecondaryCopy,
  REQUESTED_COPIES,
  selectSecondary,
  storeSecondaryCopy,
} from './secondary-copy.ts'
import type {
  CommittedPiece,
  Placement,
  StorageBackend,
  UploadQuote,
} from './types.ts'
import { type RetrievalUrls, resourceUrls, retrievalUrls } from './urls.ts'

/** Data-set metadata namespacing CLI uploads of raw files (`put --raw`). */
export const RAW_DATA_SET_METADATA = { source: APPLICATION_SOURCE }

/**
 * Data-set metadata for CARs of files and folders. `withIPFSIndexing` asks
 * Curio to index the CAR so `/ipfs/<rootCid>` retrieval works.
 */
export const CAR_DATA_SET_METADATA = {
  source: APPLICATION_SOURCE,
  withIPFSIndexing: '',
}

/** Longest metadata value FWSS accepts. */
const MAX_METADATA_VALUE = 96

/**
 * A step of a job, reported as progress. `link` is not a step: it reports
 * the retrieval link as soon as it works, before the commit confirms.
 */
export type JobPhase =
  | 'encrypting'
  | 'packing'
  | 'hashing'
  | 'placing'
  | 'uploading'
  | 'link'
  | 'committing'
  | 'copying'
  | 'removing'

/** Everything a put or delete job needs besides its saved record. */
export type JobContext = {
  db: DatabaseSync
  backend: StorageBackend
  chainId: string
  payer: string
  /** filecoin-api origin for retrieval links. */
  apiUrl: string
  /** Staging directory for an operation. */
  stagingDir: (operationId: string) => string
  /** Aborted on SIGINT, SIGTERM, or SIGHUP; stops at the next step. */
  signal?: AbortSignal
  /** Progress for the caller to report on stderr. */
  progress?: (event: {
    phase: JobPhase
    message: string
    data?: Record<string, unknown>
  }) => void
  /** Called once the job's operation is saved and locked. */
  onOperation?: (operation: Operation) => void
}

/** Outcome of a put, shaped for command output. */
export type PutResult = {
  operationId: string
  state: 'ready'
  resource: Resource
  urls: RetrievalUrls
  /**
   * Copies a put asked for. Fewer `resource.copies` than this means some
   * failed, and `copyFailures` says why.
   */
  requestedCopies?: number
  /** Providers that failed to store a copy, including replaced ones. */
  copyFailures?: CopyFailure[]
}

/**
 * A copy in a delete's result. `state` is `live` only in a plan that
 * nothing has signed for yet.
 */
export type RemovalReport = {
  dataSetId: string
  pieceId: string
  providerId: string
  source?: string
  resourceRef?: string
  state: 'live' | 'scheduled' | 'already_scheduled' | 'removed'
  transactionHash?: string
}

/** Outcome of a delete, shaped for command output. */
export type RemoveResult = {
  operationId: string
  state: 'removal_pending'
  /** The ref, PieceCID, root CID, or `<dataSetId>/<pieceId>` deleted. */
  target: string
  removals: RemovalReport[]
  /** Managed resources with a copy among the removals, as saved after it. */
  resources: Resource[]
}

/** Outcome of a put or delete. */
export type JobResult = PutResult | RemoveResult

/** Options for {@link startPut}. */
export type StartPutOptions = {
  path: string
  name?: string | undefined
  providerId?: bigint | undefined
  /** Store a file's exact bytes instead of a UnixFS CAR. */
  raw?: boolean | undefined
  /** Pack a folder's dot-named entries too. */
  includeHidden?: boolean | undefined
}

/** A file or directory checked for a put. */
type PutSource = {
  sourcePath: string
  kind: 'file' | 'folder'
  format: StorageFormat
  name: string
  /** Bytes of a raw file; CARs are sized after packing. */
  size?: number
}

/**
 * `lstat` a put's source, and reject one that is itself a symlink rather than
 * follow it. Only the last part of the path counts, so a symlinked parent
 * directory is fine. Resolves to `undefined` when the source can't be read.
 * `message` is the error's, because a new put and a resume recover differently.
 *
 * @see https://nodejs.org/api/fs.html#fspromiseslstatpath-options
 */
async function lstatSource(sourcePath: string, message: string) {
  const stats = await lstat(sourcePath).catch(() => undefined)
  if (stats?.isSymbolicLink()) {
    throw invalidInput(message, 'path')
  }
  return stats
}

/** Check that `path` is a storable file or directory. */
async function inspectSource(options: StartPutOptions): Promise<PutSource> {
  const sourcePath = resolve(options.path)
  const stats = await lstatSource(
    sourcePath,
    `${options.path} is a symlink; pass the path it points to.`
  )
  if (!stats || !(stats.isFile() || stats.isDirectory())) {
    throw invalidInput(`No file or directory at ${options.path}.`, 'path')
  }
  const name = options.name ?? basename(sourcePath)
  if (stats.isDirectory()) {
    if (options.raw) {
      throw invalidInput('--raw stores only files, not directories.', 'raw')
    }
    const { files } = await listEntries(sourcePath, options)
    assertContentFits(files.reduce((total, file) => total + file.size, 0))
    return { sourcePath, kind: 'folder', format: 'car', name }
  }
  if (!options.raw) {
    assertContentFits(stats.size)
    return { sourcePath, kind: 'file', format: 'car', name }
  }
  assertPieceSize(stats.size)
  return { sourcePath, kind: 'file', format: 'raw', name, size: stats.size }
}

/**
 * Storage format of a saved put. Operations saved before `format` existed
 * stored folders as CARs and files raw.
 */
function formatOf(input: Operation['input']): StorageFormat {
  return input.format ?? (input.kind === 'folder' ? 'car' : 'raw')
}

/**
 * Validate the input, save a new put operation before any external mutation,
 * then run it.
 */
export async function startPut(
  ctx: JobContext,
  options: StartPutOptions
): Promise<PutResult> {
  const source = await inspectSource(options)
  const op = createOperation(ctx.db, {
    action: 'put',
    resourceRef: createId('res'),
    chainId: ctx.chainId,
    payer: ctx.payer,
    input: {
      sourcePath: source.sourcePath,
      name: source.name,
      kind: source.kind,
      format: source.format,
      includeHidden: options.includeHidden,
      providerId: options.providerId?.toString(),
      // secondary-copy: remove to go back to one copy.
      copies: REQUESTED_COPIES,
    },
  })
  const result = await runOperation(ctx, op.id)
  if (result.state !== 'ready') {
    throw new Error(`Operation ${op.id} is not a put.`)
  }
  return result
}

/** Staging directories currently being written by this process. */
const activeStaging = new Set<string>()

/**
 * Remove orphaned `staging/op_*` directories left behind by a hard crash
 * (such as SIGKILL or power loss) during staging before `createOperation`
 * saved the row. Saved operations and directories held by a live sibling
 * process are left untouched.
 */
async function sweepOrphanedStaging(ctx: JobContext): Promise<void> {
  const root = dirname(ctx.stagingDir('op_probe'))
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('op_')) continue
    const dir = join(root, entry.name)
    if (activeStaging.has(dir)) continue
    if (getOperation(ctx.db, entry.name)) continue
    const rawPid = await readFile(join(dir, STAGING_PID_FILE), 'utf8').catch(
      () => undefined
    )
    const pid = rawPid == null ? Number.NaN : Number(rawPid.trim())
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      pid !== process.pid &&
      isAlive(pid)
    ) {
      continue
    }
    // Recheck `state.db` right before deletion: a sibling commits its
    // operation row before deleting `.staging-pid`, so a row created during
    // our `readFile` await is guaranteed to be visible here.
    if (getOperation(ctx.db, entry.name)) continue
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Options for {@link startEncryptedPut}. */
export type StartEncryptedPutOptions = {
  path: string
  /** Public piece name; default `encrypted.fee`. */
  name?: string | undefined
  providerId?: bigint | undefined
  includeHidden?: boolean | undefined
  /** The group to write under; undefined for the Grant's own. */
  group?: string | undefined
  /** The session key and its Grants, for the encryption package. */
  credentials: EncryptionSession
  /** `foc/enc`, `foc/gkid`, and `foc/kc` for the Grant's group key. */
  dataSetMetadata: Record<string, string>
  /** For `grant_required` and `grant_refused` steps. */
  network: Network
}

/**
 * Encrypt a file or folder and store it like a plain put. The input is
 * walked, planned, preflight-quoted against the inner CAR lower bound,
 * encrypted, and staged as `encrypted.fee` before the operation is saved, so
 * nothing paid runs and no large file is staged when funds are short, and the
 * saved operation never records where the input was. The rest is a put of the
 * staged file, which a resume uploads as it is.
 *
 * @see ../../../../docs/filecoin/encryption.md#what-the-cli-has-to-match
 */
export async function startEncryptedPut(
  ctx: JobContext,
  options: StartEncryptedPutOptions
): Promise<PutResult> {
  const source = await inspectEncrypted(options.path, {
    includeHidden: options.includeHidden,
    signal: ctx.signal,
  })
  ctx.progress?.({ phase: 'encrypting', message: 'Planning the encryption' })
  const plan = await planEncrypted(source, options.group, options.network, {
    signal: ctx.signal,
  })
  ctx.signal?.throwIfAborted()
  const metadata = { ...CAR_DATA_SET_METADATA, ...options.dataSetMetadata }
  ctx.progress?.({
    phase: 'encrypting',
    message: 'Checking funds',
  })
  const primary = await ctx.backend.selectPlacement({
    metadata,
    providerId: options.providerId,
  })
  // secondary-copy: remove to go back to one copy, and quote [primary].
  let secondary: Placement | undefined
  try {
    secondary = await selectSecondary(ctx.backend, { metadata, primary })
  } catch (error) {
    if (ctx.signal?.aborted) throw error
  }
  const placements = secondary ? [primary, secondary] : [primary]
  // Gate on `plan.contentLength`, a strict lower bound of the outer CAR, so a
  // wallet funded for the exact outer CAR is never rejected early. When that
  // check fails, report the deposit for `encryptedSize` (the upper bound,
  // matching `--dry-run`) so one deposit covers the outer CAR after staging.
  const quote = await ctx.backend.quote({
    size: plan.contentLength,
    placements,
  })
  if (!quote.ready) {
    const upper = await ctx.backend.quote({
      size: encryptedSize(plan, options.group),
      placements,
    })
    throw insufficientFunds(upper.ready ? quote : upper)
  }
  ctx.signal?.throwIfAborted()
  const id = createId('op')
  const dataSets = await ctx.backend.listDataSets()
  ctx.signal?.throwIfAborted()
  await sweepOrphanedStaging(ctx)
  ctx.progress?.({
    phase: 'encrypting',
    message: `Encrypting ${source.kind === 'folder' ? `${source.files} file(s)` : 'the file'}`,
  })
  const dir = ctx.stagingDir(id)
  activeStaging.add(dir)
  let op: Operation
  try {
    const staged = await stageEncrypted({
      source,
      plan,
      dir,
      credentials: options.credentials,
      dataSets,
      group: options.group,
      network: options.network,
      signal: ctx.signal,
    })
    try {
      op = createOperation(ctx.db, {
        id,
        action: 'put',
        resourceRef: createId('res'),
        chainId: ctx.chainId,
        payer: ctx.payer,
        input: {
          name: options.name ?? ENCRYPTED_FILE_NAME,
          kind: source.kind,
          format: 'car',
          encrypted: true,
          ...(staged.group == null ? {} : { group: staged.group }),
          dataSetMetadata: staged.dataSetMetadata,
          providerId: options.providerId?.toString(),
          // secondary-copy: remove to go back to one copy.
          copies: REQUESTED_COPIES,
        },
      })
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    await rm(join(dir, STAGING_PID_FILE), { force: true }).catch(
      () => undefined
    )
  } finally {
    activeStaging.delete(dir)
  }
  const result = await runOperation(ctx, op.id)
  if (result.state !== 'ready') {
    throw new Error(`Operation ${op.id} is not a put.`)
  }
  return result
}

/** What a put would do, from {@link estimatePut}. */
export type PutEstimate = {
  kind: 'file' | 'folder'
  name: string
  /** Bytes to store: the raw file, or the packed CAR. */
  size: number
  /** Files in a directory; 1 for a file. */
  files: number
  /** IPFS root CID of a CAR; absent for a raw file. */
  rootCid?: string
  /** Chosen provider and quote, when a session key is available. */
  placement?: Placement
  /** Provider of the second copy, when one answers. */
  secondaryPlacement?: Placement
  /** Price of every copy together. */
  quote?: UploadQuote
}

/** Options for {@link estimatePut}. */
export type EstimatePutOptions = StartPutOptions & {
  /** Prices the upload; omitted when not logged in. */
  backend?: StorageBackend | undefined
  /** Stops reading the input. */
  signal?: AbortSignal | undefined
}

/**
 * Describe a put without side effects on providers or the chain: content
 * inventory, stored size, and, with a backend, the provider it would use and
 * what it would cost. CARs are packed only to measure them; nothing is
 * written to disk.
 */
export async function estimatePut(
  options: EstimatePutOptions
): Promise<PutEstimate> {
  const source = await inspectSource(options)
  let estimate: PutEstimate
  if (source.format === 'raw') {
    estimate = {
      kind: source.kind,
      name: source.name,
      size: source.size ?? 0,
      files: 1,
    }
  } else {
    const plan = source.kind === 'folder' ? planDirectory : planFile
    const packed = await plan(source.sourcePath, {
      ...PACK_OPTIONS,
      includeHidden: options.includeHidden,
      signal: options.signal,
    })
    assertPieceSize(packed.size)
    estimate = {
      kind: source.kind,
      name: source.name,
      size: packed.size,
      files: packed.files,
      rootCid: packed.rootCid.toString(),
    }
  }
  if (!options.backend) return estimate
  return {
    ...estimate,
    ...(await priceOn(options.backend, {
      metadata: metadataFor(source.format),
      providerId: options.providerId,
      size: estimate.size,
    })),
  }
}

/** Options for {@link estimateEncryptedPut}. */
export type EstimateEncryptedPutOptions = {
  path: string
  name?: string | undefined
  providerId?: bigint | undefined
  includeHidden?: boolean | undefined
  group?: string | undefined
  network: Network
  /**
   * The data set metadata of the Grant the put would write with. Without
   * it, or without a backend, nothing is priced.
   */
  dataSetMetadata?: Record<string, string> | undefined
  backend?: StorageBackend | undefined
  /** Stops reading the input. */
  signal?: AbortSignal | undefined
}

/**
 * Describe an encrypted put without encrypting or staging anything: the
 * inner CAR is planned to measure it, and the size is the most the outer
 * CAR takes, from `wrapOverhead`. The estimate names nothing inside the
 * input and has no root CID: the plaintext root stays private, and the
 * encrypted root exists only once the put encrypts.
 */
export async function estimateEncryptedPut(
  options: EstimateEncryptedPutOptions
): Promise<PutEstimate> {
  const source = await inspectEncrypted(options.path, {
    includeHidden: options.includeHidden,
    signal: options.signal,
  })
  const plan = await planEncrypted(source, options.group, options.network, {
    signal: options.signal,
  })
  const estimate: PutEstimate = {
    kind: source.kind,
    name: options.name ?? ENCRYPTED_FILE_NAME,
    size: encryptedSize(plan, options.group),
    files: source.files,
  }
  if (!(options.backend && options.dataSetMetadata)) return estimate
  return {
    ...estimate,
    ...(await priceOn(options.backend, {
      metadata: { ...CAR_DATA_SET_METADATA, ...options.dataSetMetadata },
      providerId: options.providerId,
      size: estimate.size,
    })),
  }
}

/** Choose the providers of both copies and price `size` bytes on them. */
async function priceOn(
  backend: StorageBackend,
  options: {
    metadata: MetadataObject
    providerId?: bigint | undefined
    size: number
  }
): Promise<Pick<PutEstimate, 'placement' | 'secondaryPlacement' | 'quote'>> {
  const { metadata } = options
  const placement = await backend.selectPlacement({
    metadata,
    providerId: options.providerId,
  })
  // secondary-copy: remove to go back to one copy.
  const secondaryPlacement = await selectSecondary(backend, {
    metadata,
    primary: placement,
  })
  const quote = await backend.quote({
    size: options.size,
    placements: secondaryPlacement
      ? [placement, secondaryPlacement]
      : [placement],
  })
  return {
    placement,
    ...(secondaryPlacement ? { secondaryPlacement } : {}),
    quote,
  }
}

/**
 * Run or resume an operation. A completed operation returns its saved
 * outcome. Otherwise this takes the execution lock, continues from the saved
 * checkpoint, and records failures so the job can be resumed with
 * `filecoin operations resume`.
 */
export async function runOperation(
  ctx: JobContext,
  operationId: string
): Promise<JobResult> {
  const saved = getOperation(ctx.db, operationId)
  if (!saved) throw notFound(`Operation ${operationId} not found.`)
  if (saved.executionStatus === 'completed') return savedOutcome(ctx, saved)
  const op = acquireOperation(ctx.db, operationId)
  try {
    ctx.onOperation?.(op)
    return op.action === 'put'
      ? await runPut(ctx, op)
      : await runRemove(ctx, op)
  } catch (error) {
    updateOperation(ctx.db, op.id, {
      executionStatus: 'failed',
      pid: null,
      error: ctx.signal?.aborted
        ? 'Interrupted'
        : error instanceof Error
          ? error.message
          : String(error),
    })
    // clipact reports an interruption itself, with the checkpoint's steps.
    if (ctx.signal?.aborted) throw error
    throw operationError(error, op.id)
  } finally {
    releaseOperation(op.id)
  }
}

/** The saved outcome of a completed operation; nothing is re-run. */
export function savedOutcome(
  ctx: Pick<JobContext, 'db' | 'apiUrl'>,
  op: Operation
): JobResult {
  if (op.action === 'delete') return removeResult(ctx, op)
  const resource = op.resourceRef && getResource(ctx.db, op.resourceRef)
  if (!resource) {
    throw notFound(`Resource ${op.resourceRef} of ${op.id} no longer exists.`)
  }
  return putResult(ctx, op, resource)
}

/** Shape a finished put and its resource for command output. */
function putResult(
  ctx: Pick<JobContext, 'apiUrl'>,
  op: Operation,
  resource: Resource
): PutResult {
  return {
    operationId: op.id,
    state: 'ready',
    resource,
    urls: resourceUrls(resource, ctx.apiUrl),
    ...copyReport(op),
  }
}

/**
 * Save the resources and mark the operation completed in one transaction, so
 * a stop at this point leaves a finished job, never a half-finished one.
 */
function complete(
  ctx: JobContext,
  op: Operation,
  resources: Resource | Resource[],
  checkpoint: Checkpoint = {}
): void {
  transaction(ctx.db, () => {
    for (const resource of [resources].flat()) saveResource(ctx.db, resource)
    updateOperation(ctx.db, op.id, {
      executionStatus: 'completed',
      phase: 'done',
      pid: null,
      error: null,
      checkpoint,
    })
  })
}

/** Pack options that stop a CAR at the largest piece size. */
const PACK_OPTIONS = { maxSize: SIZE_CONSTANTS.MAX_UPLOAD_SIZE }

/**
 * Reject content whose CAR cannot fit in a piece before packing it. A CAR
 * holds every byte of its files, so content over the limit makes a CAR over
 * it. The packing cap in {@link PACK_OPTIONS} catches the rest.
 */
function assertContentFits(bytes: number): void {
  if (bytes > SIZE_CONSTANTS.MAX_UPLOAD_SIZE) {
    throw invalidInput(
      `Content must be at most ${SIZE_CONSTANTS.MAX_UPLOAD_SIZE} bytes; got ${bytes}.`,
      'path'
    )
  }
}

/** Reject sizes outside the PDP piece limits. */
function assertPieceSize(size: number): void {
  if (
    size < SIZE_CONSTANTS.MIN_UPLOAD_SIZE ||
    size > SIZE_CONSTANTS.MAX_UPLOAD_SIZE
  ) {
    throw invalidInput(
      `Content must be between ${SIZE_CONSTANTS.MIN_UPLOAD_SIZE} and ${SIZE_CONSTANTS.MAX_UPLOAD_SIZE} bytes; got ${size}.`,
      'path'
    )
  }
}

/** Data-set metadata for a storage format. */
function metadataFor(format: StorageFormat) {
  return format === 'car' ? CAR_DATA_SET_METADATA : RAW_DATA_SET_METADATA
}

/**
 * Data-set metadata of a saved put. An encrypted put adds `foc/enc`,
 * `foc/gkid`, and `foc/kc`, so its copies never share a data set with plain
 * uploads, whose metadata must match exactly.
 */
function metadataOf(input: Operation['input']): MetadataObject {
  const metadata = metadataFor(formatOf(input))
  return input.encrypted
    ? { ...metadata, ...input.dataSetMetadata }
    : { ...metadata }
}

/** Piece metadata of a put: its display name and any IPFS root CID. */
function pieceMetadataFor(op: Operation, name: string): MetadataObject {
  return {
    name: name.slice(0, MAX_METADATA_VALUE),
    ...(op.checkpoint.rootCid ? { ipfsRootCID: op.checkpoint.rootCid } : {}),
  }
}

/**
 * Compute the PieceCID of a file by streaming it. Aborting `signal` destroys
 * the read stream, which stops the hashing.
 */
async function pieceCidOf(path: string, signal?: AbortSignal): Promise<string> {
  const stream = createReadStream(path, { signal })
  return (await Piece.calculate(stream)).toString()
}

/** Save checkpoint fields and return the updated operation. */
function save(
  ctx: JobContext,
  op: Operation,
  checkpoint: Checkpoint,
  phase?: Operation['phase']
): Operation {
  return updateOperation(ctx.db, op.id, {
    checkpoint,
    ...(phase ? { phase } : {}),
  })
}

/**
 * Put steps: pack (CARs), identify, place, upload, commit, record. Each
 * step saves its result first, so a resumed job skips completed work and
 * never sends a second commit for the same content.
 */
async function runPut(ctx: JobContext, op: Operation): Promise<PutResult> {
  const { input } = op
  const kind = input.kind ?? 'file'
  const format = formatOf(input)
  const name = input.name ?? 'upload'
  const signal = ctx.signal
  // An encrypted put uploads the `encrypted.fee` it staged before it saved
  // the operation, and never saved where its input was.
  const encrypted = input.encrypted === true
  const sourcePath = encrypted
    ? join(ctx.stagingDir(op.id), ENCRYPTED_FILE_NAME)
    : input.sourcePath
  if (!sourcePath) throw new Error(`Operation ${op.id} has no source.`)
  const label = encrypted ? ENCRYPTED_FILE_NAME : sourcePath
  // A resume takes no path, so only the saved one can change.
  const symlinked = `${label} is a symlink. Replace it with the file or folder itself, then resume operation ${op.id}.`

  const stored = Boolean(op.checkpoint.commit || op.checkpoint.stored)
  let placement: Placement
  if (format === 'car') {
    // First pass: build the DAG, unless the piece is already stored.
    let car: DfsCar | undefined
    if (!stored) {
      op = save(ctx, op, {}, 'packing')
      ctx.progress?.({ phase: 'packing', message: `Packing ${label}` })
      signal?.throwIfAborted()
      if (encrypted) await assertStaged(op, sourcePath)
      await lstatSource(sourcePath, symlinked)
      const plan = kind === 'folder' && !encrypted ? planDirectory : planFile
      car = await plan(sourcePath, {
        ...PACK_OPTIONS,
        includeHidden: input.includeHidden,
        signal,
      })
      signal?.throwIfAborted()
      const rootCid = car.rootCid.toString()
      if (op.checkpoint.rootCid && op.checkpoint.rootCid !== rootCid) {
        throw encrypted
          ? stagingChanged(op)
          : sourceChanged(
              `${sourcePath} changed since operation ${op.id} started.`,
              sourcePath
            )
      }
      // A PieceCID saved without `stored` is from a staged CAR of an older
      // version. The DFS CAR has other bytes, so the upload replaces it.
      op = save(
        ctx,
        op,
        { rootCid, size: car.size, pieceCid: undefined },
        'storing'
      )
    }
    const size = op.checkpoint.size
    if (size == null) throw new Error(`Operation ${op.id} has no CAR size.`)
    assertPieceSize(size)
    ;({ op, placement } = await place(ctx, op, size))

    // Second pass: stream the CAR to the provider, which hashes it on the
    // way. The PieceCID is known only afterward, so `hasPiece` cannot skip
    // the upload.
    if (car) {
      ctx.progress?.({
        phase: 'uploading',
        message: `Uploading ${size} bytes to provider ${placement.providerId}`,
      })
      const { pieceCid } = await uploadCar(ctx, placement, car)
      op = save(ctx, op, { pieceCid, stored: true })
    }
  } else {
    signal?.throwIfAborted()
    if (!stored) await lstatSource(sourcePath, symlinked)
    const size = (await stat(sourcePath)).size
    assertPieceSize(size)
    ctx.progress?.({ phase: 'hashing', message: 'Computing PieceCID' })
    const pieceCid = await pieceCidOf(sourcePath, signal)
    if (op.checkpoint.pieceCid && op.checkpoint.pieceCid !== pieceCid) {
      throw sourceChanged(
        `${sourcePath} changed since operation ${op.id} started.`,
        sourcePath
      )
    }
    op = save(ctx, op, { pieceCid, size }, 'storing')
    ;({ op, placement } = await place(ctx, op, size))

    // Upload unless the provider already has the piece.
    if (!stored) {
      const present = await ctx.backend.hasPiece({
        serviceURL: placement.serviceURL,
        pieceCid,
      })
      if (!present) {
        ctx.progress?.({
          phase: 'uploading',
          message: `Uploading ${size} bytes to provider ${placement.providerId}`,
        })
        await ctx.backend.upload({
          serviceURL: placement.serviceURL,
          path: sourcePath,
          size,
          pieceCid,
        })
      }
      op = save(ctx, op, { stored: true })
    }
  }
  const { pieceCid, size } = op.checkpoint
  if (!pieceCid || size == null) {
    throw new Error(`Operation ${op.id} has no stored piece.`)
  }

  // Links that work before the commit confirms. The provider hint makes
  // filecoin-api redirect to the provider, which serves a parked piece at once.
  // A CAR's browser link needs Curio's IPFS index, which Curio starts
  // building when it receives the commit, so it is reported after sending.
  const early = retrievalUrls({
    apiUrl: ctx.apiUrl,
    chainId: op.chainId,
    pieceCid,
    rootCid: op.checkpoint.rootCid,
    providerId: placement.providerId.toString(),
    encrypted,
  })
  const reportLink = () =>
    ctx.progress?.({
      phase: 'link',
      message: early.browser ?? early.piece,
      data: { pieceCid, urls: early },
    })
  if (format === 'raw') reportLink()

  const committed = await commit(
    ctx,
    op,
    placement,
    { pieceCid, name },
    format === 'car' ? reportLink : undefined
  )
  op = getOperation(ctx.db, op.id) as Operation

  // secondary-copy: remove to go back to one copy.
  const secondary = await storeSecondaryCopy(ctx, op, {
    primary: placement,
    pieceCid,
    metadata: metadataOf(input),
    pieceMetadata: pieceMetadataFor(op, name),
  })
  op = secondary.op

  // Once committed, the indexer ranks the copies; the links need no hint.
  const urls = retrievalUrls({
    apiUrl: ctx.apiUrl,
    chainId: op.chainId,
    pieceCid,
    rootCid: op.checkpoint.rootCid,
    encrypted,
  })

  if (!op.resourceRef) throw new Error(`Put ${op.id} has no resource ref.`)
  const resource: Resource = {
    ref: op.resourceRef,
    kind,
    name,
    chainId: op.chainId,
    payer: op.payer,
    pieceCid,
    ...(op.checkpoint.rootCid ? { rootCid: op.checkpoint.rootCid } : {}),
    size,
    copies: [
      {
        providerId: placement.providerId.toString(),
        dataSetId: committed.dataSetId.toString(),
        pieceId: committed.pieceId.toString(),
        serviceURL: placement.serviceURL,
      },
      ...(secondary.copy ? [secondary.copy] : []),
    ],
    ...(urls.browser ? { url: urls.browser } : {}),
    ...(encrypted ? { encrypted: true } : {}),
    ...(input.group == null ? {} : { group: input.group }),
    status: 'active',
    createdAt: new Date().toISOString(),
  }
  complete(ctx, op, resource, {
    dataSetId: committed.dataSetId.toString(),
    pieceId: committed.pieceId.toString(),
  })
  if (format === 'car') {
    await rm(ctx.stagingDir(op.id), { recursive: true, force: true }).catch(
      () => undefined
    )
  }
  return {
    operationId: op.id,
    state: 'ready',
    resource,
    urls,
    ...copyReport(op),
  }
}

/**
 * Check that an encrypted put's staged `encrypted.fee` is still there.
 * Encryption draws a fresh salt each time, so a lost file can't be made
 * again: only a new put can encrypt the input.
 */
async function assertStaged(op: Operation, path: string): Promise<void> {
  const stats = await stat(path).catch(() => undefined)
  if (stats?.isFile()) return
  throw new CliError({
    code: ErrorCodes.stagingMissing,
    message: `The encrypted.fee that operation ${op.id} staged is gone, and an encryption can't be repeated. Nothing was committed for it.`,
    next: [
      {
        by: 'agent',
        description: 'Run filecoin put --encrypt again on the same input',
      },
    ],
  })
}

/** `source_changed` for a staged `encrypted.fee` that no longer matches. */
function stagingChanged(op: Operation): CliError {
  return new CliError({
    code: ErrorCodes.sourceChanged,
    message: `The encrypted.fee that operation ${op.id} staged changed since it started.`,
    next: [
      {
        by: 'agent',
        description: 'Run filecoin put --encrypt again on the same input',
      },
    ],
  })
}

/**
 * Choose a provider for `size` bytes once and check the payer can afford
 * it. A resume reuses the saved placement.
 */
async function place(
  ctx: JobContext,
  op: Operation,
  size: number
): Promise<{ op: Operation; placement: Placement }> {
  const saved = placementOf(op.checkpoint)
  if (saved) return { op, placement: saved }
  ctx.progress?.({
    phase: 'placing',
    message: 'Selecting a storage provider',
  })
  const metadata = metadataOf(op.input)
  const placement = await ctx.backend.selectPlacement({
    metadata,
    providerId: op.input.providerId ? BigInt(op.input.providerId) : undefined,
  })
  // secondary-copy: remove to go back to one copy, and quote [placement].
  let secondary: Placement | undefined
  ;({ op, placement: secondary } = await planSecondaryCopy(ctx, op, {
    metadata,
    primary: placement,
  }))
  const quote = await ctx.backend.quote({
    size,
    placements: secondary ? [placement, secondary] : [placement],
  })
  if (!quote.ready) throw insufficientFunds(quote)
  op = save(ctx, op, {
    providerId: placement.providerId.toString(),
    serviceURL: placement.serviceURL,
    payee: placement.payee,
    ...(placement.dataSetId == null
      ? {}
      : {
          dataSetId: placement.dataSetId.toString(),
          clientDataSetId: placement.clientDataSetId?.toString(),
        }),
  })
  return { op, placement }
}

/**
 * Stream a planned CAR to the provider and return the PieceCID computed on
 * the way. A failure of the CAR stream, such as `source_changed`, wins over
 * the error the upload reports for the broken body.
 */
async function uploadCar(
  ctx: JobContext,
  placement: Placement,
  car: DfsCar
): Promise<{ pieceCid: string }> {
  let streamError: unknown
  async function* body(): AsyncGenerator<Uint8Array> {
    try {
      yield* car.stream({ signal: ctx.signal })
    } catch (error) {
      streamError = error
      throw error
    }
  }
  try {
    return await ctx.backend.uploadStream({
      serviceURL: placement.serviceURL,
      data: body(),
      size: car.size,
    })
  } catch (error) {
    throw streamError ?? error
  }
}

/**
 * Commit the stored piece on chain exactly once. The commit is signed with a
 * fresh nonce and saved before it is sent. A resume first asks FWSS whether
 * that nonce was used; if so, the commit landed and nothing is sent. If not,
 * the same signature is sent again, and FWSS rejects any second use of its
 * nonce, so at most one commit takes effect.
 *
 * @see https://github.com/filecoin-project/agents/issues/1
 */
async function commit(
  ctx: JobContext,
  op: Operation,
  placement: Placement,
  piece: { pieceCid: string; name: string },
  onSent?: () => void
): Promise<CommittedPiece> {
  const metadata = metadataOf(op.input)
  const pieceMetadata = pieceMetadataFor(op, piece.name)
  let signed: Commit | undefined
  if (op.checkpoint.commit) {
    signed = toCommit(op.checkpoint.commit, {
      placement,
      payer: op.payer as Address,
      pieceCid: piece.pieceCid,
      metadata,
      pieceMetadata,
    })
    const landed = await ctx.backend.findCommit({ commit: signed })
    if (landed) return landed
  }

  op = save(ctx, op, signed ? { commit: signed } : {}, 'committing')
  if (!signed) {
    ctx.progress?.({ phase: 'committing', message: 'Signing the commit' })
    signed = await ctx.backend.signCommit({
      placement,
      pieceCid: piece.pieceCid,
      metadata,
      pieceMetadata,
    })
    op = save(ctx, op, { commit: signed })
  }

  if (!op.checkpoint.transactionHash) {
    ctx.progress?.({
      phase: 'committing',
      message:
        signed.kind === 'createDataSetAndAddPieces'
          ? 'Creating data set and adding piece'
          : 'Adding piece',
    })
    const submission = await ctx.backend.submitCommit({
      serviceURL: placement.serviceURL,
      commit: signed,
    })
    op = save(ctx, op, { transactionHash: submission.transactionHash })
  }

  onSent?.()
  // clipact repeats this line with the elapsed time while the wait lasts, so
  // the user can look the transaction up meanwhile.
  const transactionHash = op.checkpoint.transactionHash as Hex
  ctx.progress?.({
    phase: 'committing',
    message: `Waiting for confirmation of transaction ${transactionHash}`,
    data: { transactionHash },
  })
  try {
    return await ctx.backend.waitForCommit({ commit: signed, transactionHash })
  } catch (error) {
    if (isCliError(error) && error.code === ErrorCodes.commitRejected) {
      // The transaction did not use the nonce; forget it so a resume sends
      // the same signature again.
      save(ctx, op, { statusUrl: undefined, transactionHash: undefined })
    }
    throw error
  }
}

/**
 * The synapse-core {@link Commit} of a saved commit. A {@link LegacyCommit}
 * saved by `filecoin` 0.7.0 and earlier holds only the signature and its
 * IDs; the rest comes from the placement and the piece it was signed for.
 * `submitCommit` sends only the pieces' CIDs and the signed `extraData`.
 */
function toCommit(
  saved: Commit | LegacyCommit,
  signedFor: {
    placement: Placement
    payer: Address
    pieceCid: string
    metadata: MetadataObject
    pieceMetadata: MetadataObject
  }
): Commit {
  if ('kind' in saved) return saved
  const { placement, payer } = signedFor
  const pieces = [
    { pieceCid: signedFor.pieceCid, metadata: signedFor.pieceMetadata },
  ]
  if (saved.created) {
    if (saved.clientDataSetId == null) {
      throw new Error('A saved create commit has no client data set ID.')
    }
    return {
      kind: 'createDataSetAndAddPieces',
      clientDataSetId: saved.clientDataSetId,
      nonce: saved.nonce,
      payee: placement.payee,
      payer,
      metadata: signedFor.metadata,
      cdn: false,
      pieces,
      extraData: saved.extraData,
    }
  }
  if (placement.dataSetId == null || placement.clientDataSetId == null) {
    throw new Error('A saved add commit has no data set IDs.')
  }
  return {
    kind: 'addPieces',
    dataSetId: placement.dataSetId.toString(),
    clientDataSetId: placement.clientDataSetId.toString(),
    nonce: saved.nonce,
    payer,
    pieces,
    extraData: saved.extraData,
  }
}

/** Error returned when the payer cannot cover an upload. */
function insufficientFunds(quote: UploadQuote): CliError {
  return new CliError({
    code: ErrorCodes.insufficientFunds,
    message:
      quote.depositNeeded === 0n
        ? 'The payer must approve Warm Storage before uploading.'
        : quote.needsApproval
          ? 'The payer must deposit USDFC and approve Warm Storage before uploading.'
          : 'The payer must deposit more USDFC before uploading.',
    details: {
      fundingUrl: quote.fundingUrl,
      depositNeeded: quote.depositNeeded.toString(),
      needsApproval: quote.needsApproval,
    },
    next: [
      {
        by: 'user',
        description:
          quote.depositNeeded === 0n
            ? `Approve Warm Storage at ${quote.fundingUrl}`
            : `Fund the account at ${quote.fundingUrl}`,
      },
    ],
  })
}

/** Rebuild a saved placement from a checkpoint. */
function placementOf(checkpoint: Checkpoint): Placement | undefined {
  if (!(checkpoint.providerId && checkpoint.serviceURL && checkpoint.payee)) {
    return undefined
  }
  return {
    providerId: BigInt(checkpoint.providerId),
    serviceURL: checkpoint.serviceURL,
    payee: checkpoint.payee as `0x${string}`,
    ...(checkpoint.dataSetId && checkpoint.clientDataSetId
      ? {
          dataSetId: BigInt(checkpoint.dataSetId),
          clientDataSetId: BigInt(checkpoint.clientDataSetId),
        }
      : {}),
  }
}

/** A stored copy a delete may remove, from local state or filecoin-api. */
export type RemovalCandidate = Copy & {
  /** Managed resource with this copy, from local state. */
  resourceRef?: string | undefined
  /** Application that created the data set, from its `source` metadata. */
  source?: string | undefined
}

/** Options for {@link planRemoval} and {@link startRemove}. */
export type RemoveOptions = {
  /** The ref, PieceCID, root CID, or `<dataSetId>/<pieceId>` to delete. */
  target: string
  /** The provider the copies were narrowed to with `--provider`. */
  providerId?: string | undefined
  /** The copies the target names. */
  copies: RemovalCandidate[]
}

/**
 * Check each copy on chain before anything is signed, because filecoin-api
 * lags the chain. Every data set must be paid for by the payer. A copy that
 * the chain shows already scheduled for removal, or removed, is kept as
 * skipped. When no live copy is left, the delete is `invalid_input`.
 *
 * @see ../../../../docs/filecoin/architecture.md#the-delete-flow
 */
export async function planRemoval(
  ctx: Pick<JobContext, 'backend' | 'payer'>,
  options: RemoveOptions
): Promise<Removal[]> {
  const removals = await Promise.all(
    options.copies.map(async (copy): Promise<Removal> => {
      const { payer, state } = await ctx.backend.pieceState({
        dataSetId: BigInt(copy.dataSetId),
        pieceId: BigInt(copy.pieceId),
      })
      if (payer && payer.toLowerCase() !== ctx.payer.toLowerCase()) {
        throw invalidInput(
          `Data set ${copy.dataSetId} is paid for by ${payer}, not ${ctx.payer}.`,
          'target'
        )
      }
      const removal: Removal = {
        providerId: copy.providerId,
        serviceURL: copy.serviceURL,
        dataSetId: copy.dataSetId,
        pieceId: copy.pieceId,
        ...(copy.resourceRef ? { resourceRef: copy.resourceRef } : {}),
        ...(copy.source ? { source: copy.source } : {}),
      }
      return state === 'live' ? removal : { ...removal, skipped: skipOf(state) }
    })
  )
  if (removals.every((removal) => removal.skipped)) {
    throw invalidInput(
      `Every copy of ${options.target} is already scheduled for removal or removed.`,
      'target'
    )
  }
  return removals
}

/** Why a copy that is not live is skipped. */
function skipOf(state: 'scheduled' | 'removed'): Removal['skipped'] {
  return state === 'scheduled' ? 'already_scheduled' : 'removed'
}

/**
 * Check the copies on chain, save a new delete operation with them, then run
 * it. The operation names a resource only when every copy with one belongs
 * to the same resource.
 */
export async function startRemove(
  ctx: JobContext,
  options: RemoveOptions
): Promise<RemoveResult> {
  const removals = await planRemoval(ctx, options)
  const refs = new Set(removals.flatMap((removal) => removal.resourceRef ?? []))
  const [ref] = refs
  const op = createOperation(ctx.db, {
    action: 'delete',
    resourceRef: refs.size === 1 ? ref : undefined,
    chainId: ctx.chainId,
    payer: ctx.payer,
    input: {
      target: options.target,
      ...(options.providerId ? { providerId: options.providerId } : {}),
    },
    checkpoint: { removals },
  })
  const result = await runOperation(ctx, op.id)
  if (result.state !== 'removal_pending') {
    throw new Error(`Operation ${op.id} is not a delete.`)
  }
  return result
}

/**
 * The copies a delete removes. A delete saved before deletes took targets
 * other than refs removes copies of its one resource, so each copy gets the
 * operation's ref. A delete saved by `filecoin` 0.7.0 and earlier names its
 * one copy, and its transaction, in flat checkpoint fields.
 */
function removalsOf(op: Operation): Removal[] {
  const { removals, providerId, serviceURL, dataSetId, pieceId } = op.checkpoint
  const ref = op.input.target === undefined ? op.resourceRef : undefined
  const owned = (removal: Removal): Removal =>
    ref && !removal.resourceRef ? { ...removal, resourceRef: ref } : removal
  if (removals) return removals.map(owned)
  if (!(serviceURL && dataSetId && pieceId)) {
    throw new Error(`Operation ${op.id} is missing its removal target.`)
  }
  return [
    owned({
      providerId: providerId ?? '',
      serviceURL,
      dataSetId,
      pieceId,
      ...(op.checkpoint.transactionHash
        ? { transactionHash: op.checkpoint.transactionHash }
        : {}),
    }),
  ]
}

/** Shape a saved removal for command output. */
export function reportRemoval(removal: Removal): RemovalReport {
  return {
    dataSetId: removal.dataSetId,
    pieceId: removal.pieceId,
    providerId: removal.providerId,
    ...(removal.source ? { source: removal.source } : {}),
    ...(removal.resourceRef ? { resourceRef: removal.resourceRef } : {}),
    state: removal.skipped ?? (removal.scheduled ? 'scheduled' : 'live'),
    ...(removal.transactionHash
      ? { transactionHash: removal.transactionHash }
      : {}),
  }
}

/** Shape a finished delete for command output, with its resources as saved. */
function removeResult(
  ctx: Pick<JobContext, 'db'>,
  op: Operation
): RemoveResult {
  const removals = removalsOf(op)
  const refs = new Set(removals.flatMap((removal) => removal.resourceRef ?? []))
  return {
    operationId: op.id,
    state: 'removal_pending',
    target: op.input.target ?? op.resourceRef ?? '',
    removals: removals.map(reportRemoval),
    resources: [...refs].flatMap((ref) => getResource(ctx.db, ref) ?? []),
  }
}

/**
 * The managed resources with a copy among finished removals, updated. A
 * resource with no copy left becomes `removal_pending` and keeps its copies;
 * one with copies left stays `active` with only those.
 */
function afterRemoval(ctx: JobContext, removals: Removal[]): Resource[] {
  const gone = new Set(
    removals.map((removal) => `${removal.dataSetId}/${removal.pieceId}`)
  )
  const refs = new Set(removals.flatMap((removal) => removal.resourceRef ?? []))
  return [...refs].flatMap((ref) => {
    const resource = getResource(ctx.db, ref)
    if (!resource) return []
    const left = resource.copies.filter(
      (copy) => !gone.has(`${copy.dataSetId}/${copy.pieceId}`)
    )
    return left.length === 0
      ? { ...resource, status: 'removal_pending' as const }
      : { ...resource, copies: left }
  })
}

/**
 * Schedule removal of each copy and wait for each transaction. The providers
 * delete the data at their next proving boundary, so the result is
 * `removal_pending`. A reverted transaction leaves the resources as they
 * were; a resume skips the copies already scheduled, and checks the chain
 * again before it signs for the others.
 */
async function runRemove(
  ctx: JobContext,
  op: Operation
): Promise<RemoveResult> {
  const removals = removalsOf(op)
  const resumed = op.phase !== 'queued'
  const saveRemovals = () => {
    op = save(ctx, op, { removals, transactionHash: undefined })
  }
  op = save(ctx, op, {}, 'removing')
  for (const [index, removal] of removals.entries()) {
    if (removal.scheduled || removal.skipped) continue
    const dataSetId = BigInt(removal.dataSetId)
    const pieceId = BigInt(removal.pieceId)
    if (!removal.transactionHash) {
      if (resumed) {
        const { state } = await ctx.backend.pieceState({ dataSetId, pieceId })
        if (state !== 'live') {
          removals[index] = { ...removal, skipped: skipOf(state) }
          saveRemovals()
          continue
        }
      }
      ctx.progress?.({
        phase: 'removing',
        message: `Scheduling removal of piece ${pieceId} from data set ${dataSetId}`,
      })
      const { transactionHash } = await ctx.backend.schedulePieceRemoval({
        serviceURL: removal.serviceURL,
        dataSetId,
        pieceId,
      })
      removals[index] = { ...removal, transactionHash }
      saveRemovals()
    }
    const hash = removals[index]?.transactionHash as Hex
    ctx.progress?.({
      phase: 'removing',
      message: `Waiting for confirmation of removal transaction ${hash}`,
      data: { transactionHash: hash },
    })
    const { scheduled } = await ctx.backend.waitForRemoval({
      transactionHash: hash,
      dataSetId,
      pieceId,
    })
    if (!scheduled) {
      // The transaction had no effect; a resume signs a new one.
      removals[index] = { ...removal, transactionHash: undefined }
      saveRemovals()
      throw new CliError({
        code: ErrorCodes.removalReverted,
        message: `Removal transaction ${hash} did not schedule piece ${pieceId} of data set ${dataSetId} for removal; it is still stored.`,
      })
    }
    removals[index] = { ...removal, transactionHash: hash, scheduled: true }
    saveRemovals()
  }
  complete(ctx, op, afterRemoval(ctx, removals), { removals })
  return removeResult(ctx, getOperation(ctx.db, op.id) as Operation)
}
