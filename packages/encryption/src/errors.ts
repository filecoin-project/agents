/**
 * Errors this package raises. Every message is safe to print: it never holds a
 * plaintext name, path, or CID. It may hold public values, such as an envelope's
 * owner and group key id, a Grant's expiry, or a size.
 *
 * Each error carries a `code`, so a caller can attach its own next step (a
 * login command, say) without parsing the message.
 *
 * @module
 */

import { KeysmithError, type KeysmithErrorCode } from '@filoz/keysmith'

export {
  DecryptError,
  EncryptionError,
  GrantError,
  GroupKeyChoiceError,
  InnerCarError,
  InputError,
  KeyAccessError,
  NotOwnerError,
  ShareLinkError,
} from './internal/error-classes.ts'

/**
 * The system error codes {@link errorCode} copies: POSIX `errno` names that
 * file and network reads give. A word that only looks like one, such as a
 * file name in capitals, is left out.
 * See {@link https://nodejs.org/api/errors.html#common-system-errors | Node's common system errors}.
 */
const SYSTEM_CODES = new Set([
  'E2BIG',
  'EACCES',
  'EADDRINUSE',
  'EAGAIN',
  'EBADF',
  'EBUSY',
  'ECANCELED',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EDQUOT',
  'EEXIST',
  'EFBIG',
  'EHOSTUNREACH',
  'EINTR',
  'EINVAL',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENAMETOOLONG',
  'ENETDOWN',
  'ENETUNREACH',
  'ENFILE',
  'ENODEV',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'ENOTCONN',
  'ENOTDIR',
  'ENOTEMPTY',
  'ENOTFOUND',
  'ENOTSUP',
  'ENXIO',
  'EOVERFLOW',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ESPIPE',
  'ESTALE',
  'ETIMEDOUT',
  'ETXTBSY',
  'EWOULDBLOCK',
  'EXDEV',
  'ABORT_ERR',
])
/** Node's own codes: `ERR_` and capitals, as `ERR_INVALID_STATE`. */
const NODE_CODE = /^ERR_[A-Z0-9]+(?:_[A-Z0-9]+)*$/
/** A class name: PascalCase ending in `Error`, as `TypeError` or `AbortError`. Code names a class, not data. */
const SAFE_NAME = /^(?:[A-Z][A-Za-z0-9]*)?Error$/
/** Keysmith's error codes, the ones {@link errorCode} copies: any other text on `code` could be a refused value. */
const KEYSMITH_CODES: ReadonlySet<string> = new Set<KeysmithErrorCode>([
  'bad-group',
  'commitment-mismatch',
  'expired',
  'format-1',
  'invalid-signature',
  'malformed',
  'needs-piece-labels',
  'non-deterministic-signer',
  'not-covered',
  'piece-mismatch',
  'unwrap-failed',
  'widens',
  'wrong-bearer',
  'wrong-signer',
])
/** The longest code or class name {@link errorCode} copies. */
const MAX_CODE_LENGTH = 48

/**
 * The `code` of a system error (`EACCES`, `ENOSPC`, …) or Node (`ERR_…`), a
 * Keysmith error's class and code (`KeysmithError (commitment-mismatch)`), or
 * else the error's class name, never its message, which may hold a path. Any
 * other code or name, such as a file name or a key, is left out. Keysmith's
 * code tells a key Keysmith refused from a wallet that refused to sign.
 *
 * @param error - Any thrown value.
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#errors
 */
export function errorCode(error: unknown): string {
  if (error instanceof KeysmithError && KEYSMITH_CODES.has(error.code))
    return `KeysmithError (${error.code})`
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown }
  if (
    typeof code === 'string' &&
    (SYSTEM_CODES.has(code) ||
      (code.length <= MAX_CODE_LENGTH && NODE_CODE.test(code)))
  )
    return code
  if (
    typeof name === 'string' &&
    name.length <= MAX_CODE_LENGTH &&
    SAFE_NAME.test(name)
  )
    return name
  return 'unknown error'
}
