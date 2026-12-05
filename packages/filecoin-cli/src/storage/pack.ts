import { createReadStream, type Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { CliError } from 'clipact'
import type {
  DirectoryCandidate,
  FileCandidate,
  ImporterOptions,
} from 'ipfs-unixfs-importer'
import { equals } from 'multiformats/bytes'
import type { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import { ErrorCodes, invalidInput } from '../errors.ts'

/**
 * The single UnixFS profile used for every CAR: IPIP-499
 * `unixfs-v1-2025` (CIDv1, raw leaves, 1 MiB chunks), matching Filecoin Pin.
 *
 * @see https://github.com/ipfs/specs/pull/499
 */
export const IMPORTER_OPTIONS: ImporterOptions = { profile: 'unixfs-v1-2025' }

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
 * name with a backslash, and the importer reads `\/` as an escaped slash.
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
 * lists every rejected entry. A `root` whose own name ends in a backslash is
 * rejected before the walk. With `options.hideNames`, errors name no entry.
 */
export async function listEntries(
  root: string,
  options: WalkOptions = {}
): Promise<{ files: PackEntry[]; directories: string[] }> {
  // The importer would read the `/` after this name as escaped.
  if (basename(root).endsWith('\\')) {
    throw invalidInput(
      `The folder name of ${root} ends in a backslash. Rename the folder.`,
      'path'
    )
  }
  const files: PackEntry[] = []
  const directories: string[] = []
  const unsupported: UnsupportedEntry[] = []
  /**
   * Add the entries under `dir` to the lists, depth first. `rejected` means
   * that `dir` or a directory above it is already reported, so failing to read
   * there is not an error.
   */
  async function walk(dir: string, rejected = false): Promise<void> {
    /** Ignore a filesystem error under a rejected directory. */
    const ignore = (error: unknown): undefined => {
      if (!rejected) throw error
    }
    const names = ((await readdir(dir).catch(ignore)) ?? []).sort()
    for (const name of names) {
      if (!options.includeHidden && name.startsWith('.')) continue
      const path = join(dir, name)
      const stats = await lstat(path).catch(ignore)
      if (!stats) continue
      const rel = relative(root, path).split(sep).join('/')
      const kind = unsupportedKind(name, stats)
      if (kind) unsupported.push({ path: rel, kind })
      // A rejected directory is still walked, to list what it holds.
      if (stats.isDirectory()) {
        directories.push(rel)
        await walk(path, rejected || kind !== undefined)
      } else if (stats.isFile()) {
        files.push({ path: rel, size: stats.size })
      }
    }
  }
  if (options.hideNames) {
    await walk(root).catch((error: unknown) => {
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
 *
 * Parent directories are created from file paths. Passing them explicitly
 * makes the importer also emit an orphan empty-directory block, so only
 * empty directories (and an empty root) are passed as candidates.
 */
export function* directoryCandidates(
  root: string,
  name: string,
  files: PackEntry[],
  directories: string[]
): Generator<FileCandidate | DirectoryCandidate> {
  const parents = new Set(
    [...files.map((f) => f.path), ...directories].map((path) =>
      path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    )
  )
  if (!parents.has('')) yield { path: name }
  for (const directory of directories) {
    if (!parents.has(directory)) yield { path: `${name}/${directory}` }
  }
  for (const file of files) {
    yield {
      path: `${name}/${file.path}`,
      content: createReadStream(join(root, file.path)),
    }
  }
}

/** Multihash code for identity CIDs, whose digest is the block itself. */
export const IDENTITY_CODE = 0x00

/**
 * A CID for an error message: its string, or its length and codec when the
 * string would be long. A CAR section can carry a CID of megabytes, and its
 * base32 string would take far more memory.
 */
export function describe(cid: CID): string {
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
export async function assertBlock(cid: CID, bytes: Uint8Array): Promise<void> {
  const { code, digest } = cid.multihash
  let actual: Uint8Array
  if (code === sha256.code) {
    actual = (await sha256.digest(bytes)).digest
  } else if (code === IDENTITY_CODE) {
    actual = bytes
  } else {
    throw new CliError({
      code: ErrorCodes.verificationFailed,
      message: `Unsupported multihash 0x${code.toString(16)} in block ${describe(cid)}.`,
    })
  }
  if (!equals(actual, digest)) {
    throw new CliError({
      code: ErrorCodes.verificationFailed,
      message: `Block ${describe(cid)} does not match its CID.`,
    })
  }
}
