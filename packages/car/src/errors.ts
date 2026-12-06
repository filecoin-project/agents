/**
 * Typed errors thrown by `@filecoin-project/car` codecs, readers, and indexers.
 *
 * @module
 */

/** Machine-readable error code for {@link CarError}. */
export type CarErrorCode =
  | 'invalid-header'
  | 'unsupported-version'
  | 'header-too-large'
  | 'section-too-large'
  | 'invalid-section'
  | 'invalid-cid'
  | 'invalid-varint'
  | 'truncated'

/** Structured error thrown on malformed, oversized, or unsupported CARv1 input. */
export class CarError extends Error {
  /** Machine-readable failure classification. */
  readonly code: CarErrorCode

  constructor(code: CarErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CarError'
    this.code = code
  }
}
