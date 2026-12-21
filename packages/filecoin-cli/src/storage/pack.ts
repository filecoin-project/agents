import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  type Cid,
  type DirectoryCandidate,
  type FileCandidate,
  type ImportOptions,
  UNIXFS_V1_2025_CHUNK_SIZE,
  UnixFSError,
  verifyBlock,
} from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { ErrorCodes, invalidInput } from '../errors.ts'
import { openFileStream } from './files.ts'

/**
 * The single UnixFS profile used for every CAR: IPIP-499
 * `unixfs-v1-2025` (CIDv1, raw leaves, 1 MiB chunks), matching Filecoin Pin.
 *
 * @see https://github.com/ipfs/specs/pull/499
 */
export const IMPORTER_OPTIONS: ImportOptions = {}

/** A file included in a folder, relative to the packed directory. */
export type PackEntry = { path: string; size: number }

/** Which entries of a folder a walk includes. */
export type WalkOptions = {
  /**
   * Include dot-named files and directories, such as `.env`, `.git`, and
   * `.DS_Store`. The name of the walked folder never turns this on.
   */
  includeHidden?: boolean | undefined
  /**
   * Name no entry in an error: report rejected entries by kind and count,
   * and a file system error by its code, as an encrypted put must.
   */
  hideNames?: boolean | undefined
  /** Stops walking the folder. */
  signal?: AbortSignal | undefined
}

/** Why an entry cannot be packed, worded to follow its path. */
const UNSUPPORTED = {
  symlink: 'is a symlink',
  fifo: 'is a FIFO',
  socket: 'is a socket',
  device: 'is a device',
  backslash: 'has a backslash in its name',
} as const

/** An entry that cannot be packed, relative to the packed directory. */
type UnsupportedEntry = { path: string; kind: keyof typeof UNSUPPORTED }

/**
 * Why the entry `name` cannot be packed, from its `lstat` result, or
 * `undefined` when it can. Its type counts before its name. `get` refuses a
 * name with a backslash so Windows paths cannot be escaped.
 *
 * @see https://nodejs.org/api/fs.html#class-fsstats
 */
function unsupportedKind(
  name: string,
  stats: Stats
): UnsupportedEntry['kind'] | undefined {
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isFIFO()) return 'fifo'
  if (stats.isSocket()) return 'socket'
  if (stats.isBlockDevice() || stats.isCharacterDevice()) return 'device'
  if (name.includes('\\')) return 'backslash'
  return undefined
}

/**
 * An `invalid_input` error with one `details` issue for each entry that cannot
 * be packed. The message names the first one, because a saved operation keeps
 * only the message.
 *
 * @see ../../../../docs/filecoin/architecture.md#car-packing
 */
function unsupportedEntries(entries: UnsupportedEntry[]): CliError {
  const count = entries.length === 1 ? '1 entry' : `${entries.length} entries`
  const problems = entries.map(
    ({ path, kind }) => `${path} ${UNSUPPORTED[kind]}`
  )
  return new CliError({
    code: 'invalid_input',
    message: `The folder has ${count} that cannot be uploaded. First: ${problems[0]}.`,
    details: problems.map((message) => ({ path: 'path', message })),
  })
}

/** How an encrypted put names each kind of rejected entry, and the fix. */
const HIDDEN = {
  symlink: [
    'symlink',
    'symlinks',
    'replace each with the file or folder it points to',
  ],
  fifo: ['FIFO', 'FIFOs', 'remove it or move it out of the folder'],
  socket: ['socket', 'sockets', 'remove it or move it out of the folder'],
  device: ['device', 'devices', 'remove it or move it out of the folder'],
  backslash: ['name containing "\\"', 'names containing "\\"', 'rename it'],
} as const satisfies Record<UnsupportedEntry['kind'], readonly string[]>

/**
 * {@link unsupportedEntries} for an encrypted put: the entries by kind and
 * count, never by name. A plain `--dry-run` lists them by name.
 *
 * @see https://github.com/filecoin-project/agents/issues/169
 */
function hiddenEntries(entries: UnsupportedEntry[]): CliError {
  const counts = new Map<UnsupportedEntry['kind'], number>()
  for (const { kind } of entries) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  const kinds = (Object.keys(HIDDEN) as UnsupportedEntry['kind'][]).filter(
    (kind) => counts.has(kind)
  )
  const problems = kinds.map((kind) => {
    const count = counts.get(kind) ?? 0
    const [one, many, fix] = HIDDEN[kind]
    return `${count} ${count === 1 ? one : many} (${fix})`
  })
  const count = entries.length === 1 ? '1 entry' : `${entries.length} entries`
  return new CliError({
    code: 'invalid_input',
    message: [
      `Can't encrypt this folder. ${count} can't be uploaded:`,
      ...problems.map((problem) => `  ${problem}`),
      'Names are hidden for encrypted uploads. To list them, run:',
      '  filecoin put <your folder> --dry-run    (without encryption)',
      'Nothing was uploaded.',
    ].join('\n'),
    details: problems.map((message) => ({ path: 'path', message })),
  })
}

/**
 * A file system error of an encrypted put's walk, by its code only: Node.js
 * puts the path in the message.
 */
function hiddenWalkError(error: unknown): CliError {
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : 'unknown'
  return invalidInput(
    `Can't encrypt this folder: an entry can't be read (${code}). Names are hidden for encrypted uploads. Nothing was uploaded.`,
    'path'
  )
}

/**
 * List the files and directories to pack, sorted for a deterministic DAG.
 * Dot-named entries are skipped unless `options.includeHidden` is set.
 * Symlinks are rejected rather than followed, so a publication never reaches
 * outside the chosen directory. FIFOs, sockets, devices, and names with a
 * backslash are rejected too. The walk finishes before it fails, so the error
 * lists every rejected entry. With `options.hideNames`, errors name no entry.
 */
export async function listEntries(
  root: string,
  options: WalkOptions = {}
): Promise<{ files: PackEntry[]; directories: string[] }> {
  const files: PackEntry[] = []
  const directories: string[] = []
  const unsupported: UnsupportedEntry[] = []
  /** Maximum `lstat` calls in flight per directory walk. */
  const STAT_CONCURRENCY = 64
  /** Add the entries under `dir` to the lists, depth first. */
  async function walk(dir: string): Promise<void> {
    options.signal?.throwIfAborted()
    const names = (await readdir(dir))
      .filter((name) => options.includeHidden || !name.startsWith('.'))
      .sort()
    // Stat entries in bounded parallel batches while keeping sorted order.
    const statsList: Stats[] = new Array(names.length)
    for (let start = 0; start < names.length; start += STAT_CONCURRENCY) {
      options.signal?.throwIfAborted()
      const end = Math.min(start + STAT_CONCURRENCY, names.length)
      const batch = new Array<Promise<Stats>>(end - start)
      for (let i = start; i < end; i++) {
        batch[i - start] = lstat(join(dir, names[i] as string))
      }
      const resolved = await Promise.all(batch)
      for (let i = 0; i < resolved.length; i++) {
        statsList[start + i] = resolved[i] as Stats
      }
    }
    for (let i = 0; i < names.length; i++) {
      options.signal?.throwIfAborted()
      const name = names[i] as string
      const stats = statsList[i] as Stats
      const path = join(dir, name)
      const rel = relative(root, path).split(sep).join('/')
      const kind = unsupportedKind(name, stats)
      if (kind) {
        unsupported.push({ path: rel, kind })
        continue
      }
      if (stats.isDirectory()) {
        directories.push(rel)
        await walk(path)
      } else if (stats.isFile()) {
        files.push({ path: rel, size: stats.size })
      }
    }
  }
  if (options.hideNames) {
    await walk(root).catch((error: unknown) => {
      options.signal?.throwIfAborted()
      throw hiddenWalkError(error)
    })
    if (unsupported.length > 0) throw hiddenEntries(unsupported)
    return { files, directories }
  }
  await walk(root)
  if (unsupported.length > 0) throw unsupportedEntries(unsupported)
  return { files, directories }
}

/**
 * Importer candidates for the directory at `root`, named `name`, from its
 * {@link listEntries} result. Each file candidate reads its source lazily.
 */
export function* directoryCandidates(
  root: string,
  name: string,
  files: PackEntry[],
  directories: string[],
  signal?: AbortSignal
): Generator<FileCandidate | DirectoryCandidate> {
  signal?.throwIfAborted()
  yield { path: name }
  for (const directory of directories) {
    signal?.throwIfAborted()
    yield { path: `${name}/${directory}` }
  }
  for (const file of files) {
    signal?.throwIfAborted()
    yield {
      path: `${name}/${file.path}`,
      content: openFileStream(
        join(root, file.path),
        Math.min(Math.max(file.size, 1), UNIXFS_V1_2025_CHUNK_SIZE),
        signal
      ),
    }
  }
}

/**
 * A CID for an error message: its string, or its length and codec when the
 * string would be long. A CAR section can carry a CID of megabytes, and its
 * base32 string would take far more memory.
 */
export function describe(cid: Cid): string {
  if (cid.bytes.length <= 128) return cid.toString()
  return `a ${cid.bytes.length}-byte CID with codec 0x${cid.code.toString(16)}`
}

/**
 * Check that a block's bytes hash to its CID, like ipfs-car's `--verify`.
 * A CAR verified by PieceCID is already exact, but a CAR rebuilt by a
 * gateway (for example Curio `/ipfs/…?format=car`) is only trustworthy
 * block by block.
 *
 * @see https://github.com/storacha/ipfs-car
 */
export async function assertBlock(cid: Cid, bytes: Uint8Array): Promise<void> {
  try {
    await verifyBlock(cid, bytes)
  } catch (error) {
    if (error instanceof UnixFSError) {
      if (error.code === 'block-mismatch') {
        throw new CliError({
          code: ErrorCodes.verificationFailed,
          message: `Block ${describe(cid)} does not match its CID.`,
        })
      }
      throw new CliError({
        code: ErrorCodes.verificationFailed,
        message: `Unsupported multihash 0x${cid.multihash.code.toString(16)} in block ${describe(cid)}.`,
      })
    }
    throw error
  }
}
