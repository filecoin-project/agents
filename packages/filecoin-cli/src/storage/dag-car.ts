import {
  CarError,
  DEFAULT_MAX_HEADER_BYTES,
  DEFAULT_MAX_SECTION_BYTES,
  openCar,
} from '@filecoin-project/car'
import {
  type Block,
  type Cid,
  decodeUnixfsNode,
  toCidV1,
  UnixFSError,
  type UnixFSNode,
} from '@filecoin-project/unixfs'
import { CliError } from 'clipact'
import { ErrorCodes } from '../errors.ts'
import { describe } from './pack.ts'

/**
 * `Accept` header for a trustless-gateway CAR whose blocks come depth-first,
 * parent before children, with every repeated block sent again. Curio serves
 * `/ipfs/{cid}` this way through frisbii. `downloadDag` also reads a
 * depth-first CAR that sends each block once, as Kubo's `dag export` and
 * boxo's gateway do by default.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/#car-responses
 * @see https://github.com/ipld/frisbii
 */
export const DFS_CAR_ACCEPT =
  'application/vnd.ipld.car;version=1;order=dfs;dups=y'

/** What {@link DecryptRoot.open} wrote. */
export type Decrypted = {
  kind: 'file' | 'folder'
  /** The written file or directory. */
  output: string
  size: number
  files: number
}

/**
 * A decryption that has checked every byte and holds its output staged,
 * until the caller knows the download is complete too.
 */
export type StagedDecryption = {
  /** Move the output into place. */
  publish(): Promise<Decrypted>
  /** Remove the staged output. */
  discard(): Promise<void>
}

/**
 * How a DAG walk treats a root file that is an FEE envelope. With `strict`,
 * the root must be one file and every byte of it goes to `open`, for a
 * resource that local state records as encrypted. With `detect`, the walk
 * holds the first `ENVELOPE_PROBE_BYTES` of a root file, or all of a smaller
 * one, and streams the file to `open` only when they parse as an envelope;
 * anything else is written as a plain download.
 */
export type DecryptRoot = {
  mode: 'strict' | 'detect'
  /**
   * Decrypt the envelope bytes as they arrive into a staged output, which the
   * caller publishes only once the CAR has ended and the walk has checked
   * every block. The stream errors when the download fails, and `open` must
   * then remove anything it wrote. Rejecting cancels the download.
   */
  open(envelope: ReadableStream<Uint8Array>): Promise<StagedDecryption>
}

/** Result of downloading or decrypting a DAG. */
export type DownloadDagResult = {
  /** `folder` when the root is a UnixFS directory, else `file`. */
  kind: 'file' | 'folder'
  /** The written file or directory. */
  output: string
  /** Bytes written to `output`: the sum of the extracted files' sizes. */
  size: number
  files: number
  /** URL the CAR came from, after redirects. */
  url: string
  /** Set when the root was an encrypted upload that `decrypt` opened. */
  encrypted?: true
}

/** A CARv1 stream read one section at a time; see {@link readCar}. */
export type CarStream = {
  /** The first root in the header, the only one `get` checks. */
  root: Cid | undefined
  /** How many roots the header names. */
  roots: number
  /** The next block, or `undefined` at the end of the stream. */
  next(): Promise<Block | undefined>
}

/** Map key of a block, the same for its CIDv0 and CIDv1. */
export function keyOf(cid: Cid): string {
  return toCidV1(cid).toString()
}

/** A `verification_failed` error. */
export function invalid(message: string): CliError {
  return new CliError({ code: ErrorCodes.verificationFailed, message })
}

/** An `unsafe_path` error. */
export function unsafe(message: string): CliError {
  return new CliError({ code: ErrorCodes.unsafePath, message })
}

/**
 * Decode a UnixFS dag-pb node, wrapping {@link UnixFSError} as
 * `verification_failed`.
 *
 * @see https://specs.ipfs.tech/unixfs/
 */
export function decodeNode(cid: Cid, bytes: Uint8Array): UnixFSNode {
  try {
    return decodeUnixfsNode(cid, bytes)
  } catch (error) {
    if (error instanceof UnixFSError) {
      throw invalid(`Block ${describe(cid)}: ${error.message}.`)
    }
    throw error
  }
}

/**
 * Read a CARv1 stream from `body` with `@filecoin-project/car`, checking each
 * declared length before reading the header or section in full. A header over
 * {@link DEFAULT_MAX_HEADER_BYTES}, a section over
 * {@link DEFAULT_MAX_SECTION_BYTES}, a CARv2 header, and any other framing
 * error fail with `verification_failed`. An error of `body` itself, such as
 * an abort, passes through unchanged.
 *
 * @see https://ipld.io/specs/transport/car/carv1/
 */
export async function readCar(
  body: AsyncIterable<Uint8Array>,
  url: string
): Promise<CarStream> {
  const wrap = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (error) {
      if (error instanceof CarError) {
        throw invalid(`${url} sent an invalid CAR: ${error.message}.`)
      }
      throw error
    }
  }
  const reader = await wrap(() =>
    openCar(body, {
      maxHeaderBytes: DEFAULT_MAX_HEADER_BYTES,
      maxSectionBytes: DEFAULT_MAX_SECTION_BYTES,
    })
  )
  return {
    root: reader.roots[0],
    roots: reader.roots.length,
    next: () => wrap(() => reader.next()),
  }
}

/**
 * Check that a trustless-gateway response carries a depth-first CAR content
 * type, cancelling the body if not. Returns whether repeated blocks may be
 * omitted (`dups!=y`) and must be rebuilt by the walk.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/#car-responses
 */
export async function checkCarResponse(
  response: Response & { body: ReadableStream<Uint8Array> },
  url: string
): Promise<boolean> {
  const type = response.headers.get('content-type') ?? ''
  if (!type.startsWith('application/vnd.ipld.car')) {
    await response.body.cancel()
    throw invalid(`${url} returned ${type || 'no content type'}, not a CAR.`)
  }
  if (/order=(?!dfs)/.test(type)) {
    await response.body.cancel()
    throw invalid(`${url} returned ${type}, not a depth-first CAR.`)
  }
  // With `dups=y` every repeat arrives again, so there is nothing to keep.
  return !/dups=y/.test(type)
}
