import * as z from 'zod'
import { formatDisplayPath } from '../errors.ts'
import { NETWORKS } from '../network.ts'

/**
 * Input every command that talks to the chain accepts. clipact has no global
 * options, so each command spreads this into its input schema.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md#defining-commands
 */
export const account = {
  network: z
    .enum(NETWORKS)
    .optional()
    .describe(
      'Network (default: FILECOIN_NETWORK, then the config file, then calibration)'
    ),
  sessionKey: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'Expected a 32-byte hex private key')
    .optional()
    .describe('Session key for CI, instead of the one saved by filecoin login'),
  rootAddress: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, 'Expected a 20-byte hex address')
    .optional()
    .describe(
      'Wallet that authorized the session key (FILECOIN_SESSION_KEY or --session-key-file)'
    ),
}

/** Environment variables for {@link account}; `sessionKey` is a secret. */
export const accountEnv = {
  network: 'FILECOIN_NETWORK',
  sessionKey: 'FILECOIN_SESSION_KEY',
  rootAddress: 'FILECOIN_ROOT_ADDRESS',
} as const

/**
 * Input of commands that read or write encrypted uploads: the group key
 * Grants of a session key from `--grant` or `FILECOIN_GRANT`, for cloud
 * agents, CI, or one-off runs. Replaces the Grants saved in `config.json`.
 * Accepts repeated `--grant` flags or comma-separated `fgr1_…` Grants.
 *
 * Grants are wrapped to the session key's public key and cannot decrypt data
 * without it, so `grant` is a regular input rather than a clipact secret.
 *
 * @see ../../../../docs/filecoin/encryption.md#what-the-cli-has-to-match
 */
export const encryptionAccount = {
  grant: z
    .array(z.string())
    .optional()
    .describe(
      'Group key Grants (fgr1_…, repeatable or comma-separated) for the session key, instead of the ones saved by filecoin grants import'
    ),
}

/** Environment fallback for {@link encryptionAccount}. */
export const encryptionAccountEnv = { grant: 'FILECOIN_GRANT' } as const

/** One saved Grant as `login`, `grants request`, and `grants import` report it. */
export const savedGrantSummary = z.object({
  group: z
    .string()
    .optional()
    .describe('Group it opens; absent for the whole group key'),
  expiresAt: z.string(),
})

/** One Grant's local verification status as `status` and `grants ls` report it. */
export const grantStatusEntry = z.object({
  group: z
    .string()
    .optional()
    .describe(
      'Group it opens; absent for the whole group key, or for a refused Grant that does not say'
    ),
  expiresAt: z.string().optional(),
  state: z.enum(['valid', 'expired', 'refused']),
  reason: z.string().optional().describe('The check a refused Grant failed'),
})

/** Result schema shared by `filecoin grants request` and `filecoin grants import`. */
export const grantsResult = z.object({
  network: z.string(),
  sessionAddress: z.string().describe('Session key address, lowercase'),
  rootAddress: z.string().describe('Wallet that authorized it, lowercase'),
  groupKeyId: z.string().describe('Group key id (foc/gkid)'),
  grants: z
    .array(savedGrantSummary)
    .describe('Group key Grants saved with the key'),
})

/** Formats saved Grants for humans, one line each. */
export function formatSavedGrants(
  grants: readonly { group?: string | undefined; expiresAt: string }[]
): string[] {
  return grants.map(
    (grant) =>
      `Grant for ${grant.group ? `group ${formatDisplayPath(grant.group)}` : 'the whole group key'} until ${grant.expiresAt}.`
  )
}

/** Formats Grant statuses for humans, one indented line each. */
export function formatGrantStatuses(
  grants: readonly {
    group?: string | undefined
    expiresAt?: string | undefined
    state: 'valid' | 'expired' | 'refused'
    reason?: string | undefined
  }[]
): string[] {
  return grants.map((grant) => {
    // A refused Grant may not say what it opens.
    const covers = grant.group
      ? `group ${formatDisplayPath(grant.group)}`
      : grant.state === 'refused'
        ? 'grant'
        : 'group key'
    const until = grant.expiresAt ? ` until ${grant.expiresAt}` : ''
    const reason = grant.reason ? ` (${grant.reason})` : ''
    return `  ${covers}: ${grant.state}${until}${reason}`
  })
}

/** Decimal string schema for on-chain numeric IDs (provider, data set). */
export function decimalId(label: string) {
  return z.string().regex(/^\d+$/, `Expected a decimal ${label} ID`)
}

/** Optional group path input for commands that accept `--group`. */
export const groupInput = z.string().trim().min(1).optional()

/** Provider selected for a `put --dry-run` copy. */
export const estimateProvider = z.object({
  id: z.string(),
  serviceUrl: z.string(),
  dataSetId: z
    .string()
    .optional()
    .describe('Existing data set to add to; absent when the put creates one'),
})

/** Page size and cursor of list commands. */
export const paging = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe('Maximum results per page'),
  cursor: z.string().optional().describe('nextCursor of the previous page'),
}

/** One on-chain storage occurrence of a resource. IDs are decimal strings. */
export const copy = z.object({
  providerId: z.string(),
  dataSetId: z.string(),
  pieceId: z.string(),
  serviceUrl: z.string(),
})

/** A file or folder managed by `filecoin`. */
export const resource = z.object({
  ref: z.string(),
  kind: z.enum(['file', 'folder']),
  name: z.string(),
  chainId: z.number().int(),
  payer: z.string().describe('Lowercase address of the paying wallet'),
  pieceCid: z.string(),
  rootCid: z.string().optional(),
  size: z.number().int().describe('Stored bytes'),
  copies: z.array(copy),
  url: z
    .string()
    .optional()
    .describe('Link a browser renders; absent for encrypted uploads'),
  encrypted: z
    .boolean()
    .optional()
    .describe(
      'Encrypted by put --encrypt: rootCid and pieceCid are of the ciphertext, and name is the public --name or encrypted.fee'
    ),
  group: z
    .string()
    .optional()
    .describe('Group an encrypted upload is written under'),
  status: z.enum(['active', 'removal_pending']),
  createdAt: z.string(),
})

/**
 * Common fields of a filecoin-api piece, linked to its managed resource when
 * one is present in local state.
 */
export const pieceBase = z.object({
  pieceId: z.string(),
  pieceCid: z.string().optional(),
  size: z.number().int().optional().describe('Bytes before padding'),
  metadata: z.record(z.string(), z.unknown()),
  removed: z.boolean(),
  addedAtBlock: z.string().optional(),
  resourceRef: z
    .string()
    .optional()
    .describe('Managed resource stored as this piece, from local state'),
})

/**
 * One piece the wallet pays for, from filecoin-api. `name` and `rootCid` come
 * from the piece metadata that `put` writes; `resourceRef` from local state.
 */
export const storedPiece = pieceBase.extend({
  dataSetId: z.string(),
  providerId: z.string().optional(),
  rootCid: z
    .string()
    .optional()
    .describe('IPFS root CID, from the ipfsRootCID piece metadata'),
  name: z.string().optional().describe('From the name piece metadata'),
  url: z
    .string()
    .optional()
    .describe('filecoin-api link a browser renders; absent without a CID'),
})

/** filecoin-api retrieval URLs, which redirect to a provider or a gateway. */
export const urls = z.object({
  piece: z.string().describe('Exact stored bytes'),
  browser: z
    .string()
    .optional()
    .describe(
      'Link a browser renders: a folder through filecoin.page. Absent for encrypted uploads'
    ),
})

/** A provider that failed to store a copy, and why. */
export const copyFailure = z.object({
  providerId: z.string().optional(),
  error: z.string(),
})

/**
 * Something a put or its dry run reports because it costs more or keeps
 * fewer copies than a put into existing data sets.
 */
export const putWarning = z.object({
  code: z
    .enum(['new_data_set', 'one_copy', 'missing_copy'])
    .describe(
      'new_data_set: a copy creates a data set, which adds a flat monthly fee and locks a reserve until it is terminated; one_copy: no second provider answered the dry run; missing_copy: the put kept fewer copies than it asked for'
    ),
  message: z.string(),
  providerId: z.string().optional(),
  dataSetId: z.string().optional().describe('Data set the put created'),
})

/** Result of a put, or of a resumed put. */
export const putResult = {
  operationId: z.string(),
  state: z.literal('ready'),
  resource,
  urls,
  requestedCopies: z
    .number()
    .int()
    .optional()
    .describe(
      'Copies a put asked for; fewer resource.copies means some failed'
    ),
  copyFailures: z
    .array(copyFailure)
    .optional()
    .describe('Providers that failed to store a copy, including replaced ones'),
  warnings: z
    .array(putWarning)
    .optional()
    .describe(
      'Data sets the put created and copies it lacks, also printed on stderr'
    ),
}

/** One stored copy a delete removes or skips. */
export const removal = z.object({
  dataSetId: z.string(),
  pieceId: z.string(),
  providerId: z.string(),
  source: z
    .string()
    .optional()
    .describe(
      'Application that created the data set, from its source metadata'
    ),
  resourceRef: z
    .string()
    .optional()
    .describe('Managed resource with this copy, from local state'),
  state: z
    .enum(['live', 'scheduled', 'already_scheduled', 'removed'])
    .describe(
      'live: a dry run found it stored; scheduled: this delete scheduled its removal; already_scheduled or removed: skipped, nothing signed'
    ),
  transactionHash: z.string().optional(),
})

/** Result of a delete, or of a resumed delete. */
export const removeResult = {
  operationId: z.string(),
  state: z.literal('removal_pending'),
  target: z
    .string()
    .describe('Resource ref, PieceCID, root CID, or <dataSetId>/<pieceId>'),
  removals: z.array(removal),
  resources: z
    .array(resource)
    .describe(
      'Managed resources with a copy among the removals, as saved after the delete'
    ),
}

/** Formats a delete's copies for humans, one line each. */
export function formatRemovals(removals: z.input<typeof removal>[]): string[] {
  return removals.map((r) =>
    [
      `${r.dataSetId}/${r.pieceId}`.padEnd(12),
      `provider ${r.providerId}`,
      r.source ?? '',
      r.resourceRef ?? '',
      r.state,
    ]
      .filter(Boolean)
      .join('  ')
  )
}

/** Execution state of an operation. */
export const executionStatus = z.enum([
  'pending',
  'running',
  'failed',
  'completed',
])

/** One line of an operation list. */
export const operationSummary = z.object({
  id: z.string(),
  action: z.enum(['put', 'delete']),
  resourceRef: z
    .string()
    .optional()
    .describe('Absent for a delete whose pieces no managed resource holds'),
  target: z
    .string()
    .optional()
    .describe('What a delete named: a ref, PieceCID, root CID, or pair'),
  phase: z.string(),
  executionStatus,
  updatedAt: z.string(),
  error: z.string().optional(),
})

/** Formats a byte count for humans. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

/**
 * A Warm Storage data set as filecoin-api indexes it. IDs and epochs are
 * decimal strings; fields the indexer has not filled are omitted.
 *
 * @see ../../../filecoin-api-client/src/schema.ts
 */
export const dataSet = z.object({
  dataSetId: z.string(),
  providerId: z.string().optional(),
  source: z
    .string()
    .optional()
    .describe('Application that created it, from its source metadata'),
  withIpfsIndexing: z
    .boolean()
    .describe('The provider indexes its CARs and announces them to IPNI'),
  withCdn: z.boolean(),
  metadata: z.record(z.string(), z.unknown()),
  pdpRailId: z.string().describe('Filecoin Pay storage rail'),
  pdpEndEpoch: z
    .string()
    .optional()
    .describe('Epoch the service ends at; set once it is terminated'),
  deleted: z.boolean().describe('Deleted on chain'),
  createdAtBlock: z.string().optional(),
})
