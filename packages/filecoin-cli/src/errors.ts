import {
  ACCESS_KEY_PREFIX,
  GRANT_PREFIX,
} from '@filecoin-project/encryption/utils'
import { CliError, type ErrorRegistry, isCliError, type Next } from 'clipact'
import * as z from 'zod'

/**
 * Error codes `filecoin` returns besides clipact's built-ins. Codes are stable:
 * agents and scripts branch on them. {@link errors} describes each one.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#errors-next-steps-and-retries
 */
export const ErrorCodes = {
  authRequired: 'auth_required',
  loginPending: 'login_pending',
  grantPending: 'grant_pending',
  sessionExpired: 'session_expired',
  permissionDenied: 'permission_denied',
  sessionConflict: 'session_conflict',
  grantRefused: 'grant_refused',
  grantRequired: 'grant_required',
  decryptFailed: 'decrypt_failed',
  insufficientFunds: 'insufficient_funds',
  notFound: 'not_found',
  outputExists: 'output_exists',
  verificationFailed: 'verification_failed',
  unsafePath: 'unsafe_path',
  operationRunning: 'operation_running',
  operationFailed: 'operation_failed',
  sourceChanged: 'source_changed',
  stagingMissing: 'staging_missing',
  commitRejected: 'commit_rejected',
  removalReverted: 'removal_reverted',
} as const

/** `details` fields of a put or delete error: the operation to resume. */
const operation = {
  operationId: z
    .string()
    .optional()
    .describe(
      'Set on put and delete errors; resume it with filecoin operations resume'
    ),
}

/**
 * The error registry: a description and `details` schema for each code,
 * published by `filecoin schema <command>`.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#errors-next-steps-and-retries
 */
export const errors = {
  [ErrorCodes.authRequired]: {
    description: 'No session key for the network; run filecoin login.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.loginPending]: {
    description:
      'A session key waits for approval in the Filecoin Pay console.',
    details: z.strictObject({
      url: z.string().describe('Console page that approves the key'),
      ...operation,
    }),
  },
  [ErrorCodes.grantPending]: {
    description:
      'The approved session key waits for a group key Grant from the Filecoin Pay console.',
    details: z.strictObject({
      url: z.string().describe('Console page that issues the Grant'),
    }),
  },
  [ErrorCodes.sessionExpired]: {
    description:
      'The session key lacks a scope the command needs, or it expired.',
    details: z.strictObject({
      missing: z.array(z.string()).describe('Scopes to authorize'),
      ...operation,
    }),
  },
  [ErrorCodes.permissionDenied]: {
    description: 'The wallet owner approved fewer scopes than requested.',
    details: z.strictObject({
      missing: z.array(z.string()).describe('Scopes not granted'),
    }),
  },
  [ErrorCodes.sessionConflict]: {
    description:
      'filecoin login would replace a saved key that is pending or still valid, or was asked for a Grant on an already-approved key.',
    details: z.strictObject({
      address: z.string().describe('Saved session key address'),
      state: z
        .enum(['pending', 'approved'])
        .describe('Whether the owner has approved the saved key'),
      scopes: z.array(z.string()).describe('Scopes of the saved key'),
      url: z
        .string()
        .optional()
        .describe('Console page that approves the saved key, while pending'),
    }),
  },
  [ErrorCodes.grantRefused]: {
    description:
      'A group key Grant (fgr1_…) failed a check: it is incomplete, expired, or for another session key, owner, network, or group key.',
    details: z.strictObject({
      reason: z
        .string()
        .describe(
          'The check it failed, such as expired, wrong-owner, wrong-network, wrong-session-key, wrong-group-key, incomplete, or format-1'
        ),
    }),
  },
  [ErrorCodes.grantRequired]: {
    description:
      'put --encrypt found no Grant that writes to the group, or get or share none that opens the encrypted upload: the session holds none, they expired, none covers the group, or they cover several groups and --group is missing.',
    details: z.strictObject({
      reason: z
        .enum(['no-grant', 'expired', 'no-grant-for-group', 'ambiguous-group'])
        .describe('Why no Grant applies'),
      groups: z
        .array(z.string())
        .optional()
        .describe('Groups the held Grants cover, for ambiguous-group'),
    }),
  },
  [ErrorCodes.decryptFailed]: {
    description:
      'get or share could not open an encrypted upload or share link: it belongs to another owner or group key, the key is wrong or missing, the link expired, or the envelope or its content is damaged. Nothing was written.',
    details: z.strictObject({
      reason: z
        .string()
        .describe(
          'The encryption package code, such as not-owner, wrong-key-or-modified, truncated, format-1, needs-access-key, wrong-access-key, share-expired, other-upload, damaged-link, not-encrypted, malformed-envelope, block-mismatch, or decrypt-failed'
        ),
    }),
  },
  [ErrorCodes.insufficientFunds]: {
    description: 'The payer cannot cover the upload.',
    details: z.strictObject({
      fundingUrl: z.string().describe('Console page that funds the payer'),
      depositNeeded: z.string().describe('USDFC base units to deposit first'),
      needsApproval: z
        .boolean()
        .describe('The payer must approve Warm Storage first'),
      ...operation,
    }),
  },
  [ErrorCodes.notFound]: {
    description:
      'No managed resource, operation, provider, or piece has that name.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.outputExists]: {
    description: 'filecoin get would overwrite an existing path.',
  },
  [ErrorCodes.verificationFailed]: {
    description:
      'Retrieved bytes or blocks do not match their CIDs, or a retrieved CAR is malformed or over a size limit.',
  },
  [ErrorCodes.unsafePath]: {
    description:
      'A retrieved archive tried to write outside the output directory.',
  },
  [ErrorCodes.operationRunning]: {
    description: 'Another process is running the operation.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.operationFailed]: {
    description: 'A put or delete stopped; resume it.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.sourceChanged]: {
    description: 'A put found its source changed since it first read it.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.stagingMissing]: {
    description:
      'A resumed encrypted put lost its staged encrypted.fee, or a put saved by filecoin 0.7.0 or earlier lost its staged CAR.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.commitRejected]: {
    description: 'The commit transaction reverted or added no piece.',
    details: z.strictObject(operation),
  },
  [ErrorCodes.removalReverted]: {
    description: 'The removal transaction reverted or scheduled no removal.',
    details: z.strictObject(operation),
  },
} satisfies ErrorRegistry

/**
 * clipact's built-in errors for the CLI's folder and its `config.json` store,
 * which every command that builds an app opens.
 *
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#storage
 */
export const STORAGE_ERRORS = ['state_unwritable', 'config_invalid'] as const

/** Errors a command that signs with the session key can return. */
const SESSION_ERRORS = [
  ErrorCodes.authRequired,
  ErrorCodes.loginPending,
  ErrorCodes.sessionExpired,
]

/** Errors a command that reads account state or filecoin-api can return. */
export const READ_ERRORS = [
  ...STORAGE_ERRORS,
  ErrorCodes.authRequired,
  ErrorCodes.loginPending,
]

/** Errors a command that inspects one target by ID can return. */
export const INSPECT_ERRORS = [...READ_ERRORS, ErrorCodes.notFound]

/** Errors a command that authorizes a session key or requests a Grant can return. */
export const LOGIN_ERRORS = [
  ...READ_ERRORS,
  ErrorCodes.grantPending,
  ErrorCodes.grantRefused,
  ErrorCodes.permissionDenied,
  ErrorCodes.sessionConflict,
  ErrorCodes.sessionExpired,
]

/** Errors shared by `put` and `delete` jobs. */
const BASE_JOB_ERRORS = [
  ...STORAGE_ERRORS,
  ...SESSION_ERRORS,
  ErrorCodes.notFound,
  ErrorCodes.operationRunning,
  ErrorCodes.operationFailed,
]

/** Errors a `put` job can return. */
export const PUT_ERRORS = [
  ...BASE_JOB_ERRORS,
  ErrorCodes.insufficientFunds,
  ErrorCodes.sourceChanged,
  ErrorCodes.stagingMissing,
  ErrorCodes.commitRejected,
]

/** Errors a `delete` job can return. */
export const DELETE_ERRORS = [...BASE_JOB_ERRORS, ErrorCodes.removalReverted]

/** Errors `operations resume` can return, covering both put and delete jobs. */
export const JOB_ERRORS = [...new Set([...PUT_ERRORS, ...DELETE_ERRORS])]

/** The next step that continues an operation. */
export function resumeStep(operationId: string): Next {
  return {
    by: 'agent',
    command: `filecoin operations resume ${operationId}`,
    description: 'Continue this operation with its saved input',
  }
}

/** Codes whose `details` schema in {@link errors} has `operationId`. */
const OPERATION_CODES: ReadonlySet<string> = new Set(
  Object.entries(errors)
    .filter(
      ([, definition]) =>
        'details' in definition && 'operationId' in definition.details.shape
    )
    .map(([code]) => code)
)

/**
 * Attach an operation to an error from a put or delete: a resume step after
 * any user step, and the operation ID in `details` for codes whose schema
 * has `operationId`. Built-in codes keep their `details` unchanged. Put and
 * delete errors are never retryable, because repeating the original command
 * starts a new paid operation; resuming continues the saved one.
 *
 * @see ../../../docs/filecoin/architecture.md#output-and-errors
 */
export function operationError(error: unknown, operationId: string): CliError {
  const resume = resumeStep(operationId)
  if (isCliError(error)) {
    if (error.next?.some((step) => step.command === resume.command)) {
      return error
    }
    const details = OPERATION_CODES.has(error.code)
      ? { ...(error.details as object | undefined), operationId }
      : error.details
    return new CliError({
      code: error.code,
      message: error.message,
      retryable: false,
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(details === undefined ? {} : { details }),
      next: [...(error.next ?? []), resume],
      cause: error.cause ?? error,
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new CliError({
    code: ErrorCodes.operationFailed,
    message: `Operation ${operationId} stopped: ${message}`,
    retryable: false,
    details: { operationId },
    next: [resume],
    cause: error,
  })
}

/** An `invalid_input` error for a problem found after validation. */
export function invalidInput(message: string, path?: string): CliError {
  return new CliError({
    code: 'invalid_input',
    message,
    ...(path ? { details: [{ path, message }] } : {}),
  })
}

/**
 * Control characters (C0/C1/DEL), Unicode line/paragraph separators,
 * zero-width characters, and bidirectional controls unsafe to render raw in a
 * terminal.
 */
const DISPLAY_UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally matching control and invisible formatting characters
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/

/** Global version of {@link DISPLAY_UNSAFE} for `String.prototype.replace`. */
const DISPLAY_UNSAFE_GLOBAL = new RegExp(DISPLAY_UNSAFE.source, 'g')

/**
 * Whether `target` is safe to echo in a `not_found` message: contains no URL
 * punctuation, whitespace, control/bidi/zero-width characters, or
 * `fak1_`/`fgr1_` credential prefix.
 */
export function safeToEcho(target: string): boolean {
  return (
    !/[#:/?&=\s]/.test(target) &&
    !target.includes(ACCESS_KEY_PREFIX) &&
    !target.includes(GRANT_PREFIX) &&
    !DISPLAY_UNSAFE.test(target)
  )
}

/**
 * Escape C0/C1/DEL control characters, Unicode line/paragraph separators,
 * zero-width characters, and bidirectional controls when displaying a path in
 * human output or `output_exists` errors, leaving normal printable text (and
 * Windows path separators) untouched.
 */
export function formatDisplayPath(path: string): string {
  return path.replace(DISPLAY_UNSAFE_GLOBAL, (ch) => {
    if (ch === '\n') return '\\n'
    if (ch === '\r') return '\\r'
    if (ch === '\t') return '\\t'
    const code = ch.charCodeAt(0)
    return code < 0x100
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/** A `not_found` error with a step that lists what does exist. */
export function notFound(message: string, next?: Next): CliError {
  return new CliError({
    code: ErrorCodes.notFound,
    message,
    ...(next ? { next: [next] } : {}),
  })
}

/**
 * A `source_changed` error: the file or folder at `sourcePath` no longer
 * holds the bytes a put read from it, with a step that starts a new put.
 */
export function sourceChanged(message: string, sourcePath: string): CliError {
  return new CliError({
    code: ErrorCodes.sourceChanged,
    message,
    next: [
      {
        by: 'agent',
        command: `filecoin put ${sourcePath}`,
        description: 'Start a new put with the current content',
      },
    ],
  })
}
