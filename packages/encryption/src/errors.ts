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

/** Keysmith kebab-case error codes (e.g. `commitment-mismatch`). */
const KEYSMITH_CODE = /^[a-z0-9-]{1,32}$/

/** POSIX `errno`, Node `ERR_*`, and Web `ABORT_ERR` codes. */
const SYSTEM_CODE = /^(?:E[A-Z0-9]{2,15}|ERR_[A-Z0-9_]{1,40}|ABORT_ERR)$/

/** A PascalCase error class name ending in `Error` (e.g. `TypeError`, `AbortError`). */
const SAFE_NAME = /^(?:[A-Z][A-Za-z0-9]*)?Error$/

/** The longest code or class name {@link errorCode} copies. */
const MAX_CODE_LENGTH = 48

/**
 * The `code` of a system error (`EACCES`, `ENOSPC`, …) or Node (`ERR_…`), a
 * Keysmith error's class and code (`KeysmithError (commitment-mismatch)`), or
 * else the error's class name, never its message or path. Any other code or
 * name, such as a file name or a key, is left out.
 *
 * @param error - Any thrown value.
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#errors
 */
export function errorCode(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown }
  if (
    error instanceof Error &&
    error.name === 'KeysmithError' &&
    typeof code === 'string' &&
    KEYSMITH_CODE.test(code)
  )
    return `KeysmithError (${code})`
  if (
    typeof code === 'string' &&
    code.length <= MAX_CODE_LENGTH &&
    SYSTEM_CODE.test(code)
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
