/**
 * Typed error classes for `@filecoin-project/unixfs`.
 *
 * Every wire, codec, CID, HAMT, and importer failure carries a stable machine
 * code so callers can distinguish malformed input from programmer errors.
 *
 * @module
 */

/** Machine-readable failure codes emitted by `@filecoin-project/unixfs`. */
export type UnixFSErrorCode =
  | 'truncated'
  | 'overflow'
  | 'invalid-varint'
  | 'invalid-tag'
  | 'invalid-wire-type'
  | 'invalid-utf8'
  | 'invalid-multibase'
  | 'invalid-cid'
  | 'invalid-dag-pb'
  | 'invalid-unixfs'
  | 'invalid-hamt'
  | 'invalid-input'
  | 'path-conflict'
  | 'block-mismatch'
  | 'not-found'
  | 'unsupported'
  | 'aborted'

/**
 * Error thrown for malformed protobuf, DAG-PB, UnixFS, CID, HAMT, or importer
 * inputs.
 */
export class UnixFSError extends Error {
  /** Machine-readable failure code. */
  readonly code: UnixFSErrorCode

  /**
   * Create a new {@link UnixFSError}.
   *
   * @param code - Machine-readable failure code.
   * @param message - Human-readable explanation.
   * @param options - Standard `ErrorOptions`, such as `cause`.
   */
  constructor(code: UnixFSErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UnixFSError'
    this.code = code
  }
}
