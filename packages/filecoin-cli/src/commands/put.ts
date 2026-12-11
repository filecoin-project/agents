import { defineCommand } from 'clipact'
import * as z from 'zod'
import { ErrorCodes, PUT_ERRORS } from '../errors.ts'
import { shortenUsdfc } from '../usdfc.ts'
import {
  account,
  accountEnv,
  decimalId,
  encryptionAccount,
  encryptionAccountEnv,
  estimateProvider,
  formatBytes,
  groupInput,
  putResult,
  putWarning,
} from './shared.ts'

/** What `put --dry-run` reports instead of storing anything. */
const estimate = z.object({
  kind: z.enum(['file', 'folder']),
  name: z.string(),
  size: z
    .number()
    .int()
    .describe(
      'Bytes to store: the packed CAR, or the raw file. With --encrypt, the most the encrypted CAR can take'
    ),
  files: z.number().int(),
  rootCid: z
    .string()
    .optional()
    .describe('IPFS root CID of the CAR; absent with --raw and --encrypt'),
  encrypted: z.boolean().optional().describe('Set with --encrypt'),
  group: z
    .string()
    .optional()
    .describe('Group the upload would be written under, with --encrypt'),
  network: z.string(),
  authorization: z
    .enum([
      'ready',
      'login_required',
      'login_pending',
      'scopes_missing',
      'grant_required',
    ])
    .describe(
      'Whether the session key can sign this put; grant_required: --encrypt has no Grant for the group'
    ),
  missingScopes: z.array(z.string()).optional(),
  provider: estimateProvider.optional(),
  secondaryProvider: estimateProvider
    .optional()
    .describe('Provider of the second copy; absent when none answers'),
  cost: z
    .object({
      token: z.literal('USDFC'),
      ready: z.boolean().describe('The payer can cover it now'),
      depositNeeded: z.string(),
      needsApproval: z.boolean(),
      rateIncreasePerMonth: z
        .string()
        .describe(
          'What this put adds to the burn rate, every copy together. A new or emptied data set adds the flat per-data-set fee'
        ),
      ratePerMonth: z
        .string()
        .describe(
          'Rate of the data sets this put touches after it, every copy together; not what the put adds'
        ),
      lockup: z
        .string()
        .describe(
          'Funds this put locks, every copy together: 30 days of the rate increase, plus any lifecycle reserve, which stays locked until its data set is terminated'
        ),
      newDataSets: z.number().int().describe('Data sets this put creates'),
      burnRatePerMonthAfter: z
        .string()
        .describe("The account's burn rate after this put"),
      availableFundsAfter: z
        .string()
        .describe('Available funds after the lockup'),
      runwayDaysAfter: z
        .number()
        .int()
        .optional()
        .describe('Days the available funds last after this put'),
      copies: z
        .array(
          z.object({
            providerId: z.string(),
            dataSetId: z
              .string()
              .optional()
              .describe('Absent when the copy creates a data set'),
            rateIncreasePerMonth: z.string(),
            dataSetRatePerMonth: z
              .string()
              .describe("The data set's rate after this put"),
            lockup: z.string(),
            reserveLockup: z
              .string()
              .describe(
                'Part of lockup that goes into the lifecycle reserve, locked until the data set is terminated'
              ),
          })
        )
        .describe(
          'Each copy priced, in the order of provider, secondaryProvider'
        ),
      fundingUrl: z.string().optional(),
    })
    .optional(),
  warnings: z
    .array(putWarning)
    .optional()
    .describe('New data sets and a missing second copy'),
  checkedAt: z.string(),
})

/**
 * `filecoin put <path>`: store a file or directory as a UnixFS CAR served
 * at `/ipfs/<rootCid>`, or with `--raw` a file as its exact bytes, with two
 * copies on two providers. With `--encrypt`, the file or folder is
 * encrypted first, and the CAR holds only `encrypted.fee`.
 *
 * @see ../../../../docs/filecoin/encryption.md#what-the-cli-has-to-match
 */
export const put = defineCommand({
  name: 'put',
  description:
    'Store a file or directory as an IPFS-indexed UnixFS CAR with two copies',
  examples: [
    'filecoin put ./report.pdf',
    'filecoin put ./report.pdf --raw',
    'filecoin put ./site --name docs',
    'filecoin put ./site --include-hidden --dry-run',
    'filecoin put ./site --include-hidden',
    'filecoin put ./site --dry-run',
    'filecoin put ./notes --encrypt',
    'filecoin put ./notes --group team/notes --dry-run',
  ],
  input: z.strictObject({
    path: z.string().describe('File or directory to store'),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Display name, public piece metadata (default: basename; with --encrypt, encrypted.fee). An encrypted upload keeps its real name inside the ciphertext'
      ),
    provider: decimalId('provider')
      .optional()
      .describe('Storage provider ID of the first copy (default: automatic)'),
    raw: z
      .boolean()
      .default(false)
      .describe(
        'Store a file as its exact bytes, without a UnixFS CAR or IPFS indexing'
      ),
    includeHidden: z
      .boolean()
      .default(false)
      .describe(
        "Include all of a folder's hidden files and directories, such as .env, .git, and .DS_Store, which become public. Pass it with --dry-run too. To store only some of them, put a folder that holds just the files to publish"
      ),
    encrypt: z
      .boolean()
      .default(false)
      .describe(
        'Encrypt the file or folder before upload with a group key Grant from filecoin login --encrypt or filecoin grants request. Names, content, and the IPFS root stay private; size, owner, and group are public. At most 63.5 GiB, outer CAR included'
      ),
    group: groupInput.describe(
      'Group to encrypt under, such as team/notes; implies --encrypt. Needs a Grant that covers it'
    ),
    ...account,
    ...encryptionAccount,
  }),
  positionals: ['path'],
  env: { ...accountEnv, ...encryptionAccountEnv },
  secrets: ['sessionKey'],
  secretFiles: ['sessionKey'],
  output: z.object({
    dryRun: z.boolean(),
    operationId: putResult.operationId
      .optional()
      .describe('Set when dryRun is false'),
    state: putResult.state.optional(),
    resource: putResult.resource.optional(),
    urls: putResult.urls.optional(),
    requestedCopies: putResult.requestedCopies,
    copyFailures: putResult.copyFailures,
    warnings: putResult.warnings,
    estimate: estimate.optional().describe('Set when dryRun is true'),
  }),
  errors: [...PUT_ERRORS, ErrorCodes.grantRequired, ErrorCodes.grantRefused],
  dryRun: true,
  human: (data) => {
    if (data.estimate) {
      const e = data.estimate
      const lines = [
        `Would store ${e.encrypted ? 'encrypted ' : ''}${e.kind} ${e.name}: ${e.encrypted ? 'up to ' : ''}${formatBytes(e.size)}, ${e.files} file(s) on ${e.network}`,
        ...(e.group ? [`group: ${e.group}`] : []),
        ...(e.rootCid ? [`rootCid: ${e.rootCid}`] : []),
        `authorization: ${e.authorization}`,
      ]
      const dataSet = (p: { dataSetId?: string | undefined }) =>
        p.dataSetId ? `data set ${p.dataSetId}` : 'new data set'
      if (e.provider)
        lines.push(
          `provider: ${e.provider.id} (${e.provider.serviceUrl}), ${dataSet(e.provider)}`
        )
      if (e.secondaryProvider)
        lines.push(
          `second copy: ${e.secondaryProvider.id} (${e.secondaryProvider.serviceUrl}), ${dataSet(e.secondaryProvider)}`
        )
      if (e.cost) {
        const c = e.cost
        lines.push(
          `cost: +${shortenUsdfc(c.rateIncreasePerMonth)} USDFC/month${c.newDataSets > 0 ? ` (${c.newDataSets} new data set${c.newDataSets === 1 ? '' : 's'})` : ''}, lockup ${shortenUsdfc(c.lockup)} USDFC, ${c.ready ? 'funded' : `deposit ${c.depositNeeded} USDFC first`}`,
          `after: burn rate ${shortenUsdfc(c.burnRatePerMonthAfter)} USDFC/month, available ${shortenUsdfc(c.availableFundsAfter)} USDFC${c.runwayDaysAfter == null ? '' : `, runway ${c.runwayDaysAfter} days`}`
        )
      }
      for (const w of e.warnings ?? []) lines.push(`warning: ${w.message}`)
      return lines.join('\n')
    }
    const stored = data.resource?.copies.length ?? 0
    const requested = data.requestedCopies ?? stored
    return [
      `Stored ${data.resource?.name} (${data.resource?.ref})`,
      `copies: ${stored} of ${requested}`,
      ...(stored < requested
        ? (data.copyFailures ?? []).map(
            (f) =>
              `  failed${f.providerId ? ` on provider ${f.providerId}` : ''}: ${f.error}`
          )
        : []),
      ...(data.resource?.encrypted
        ? [
            `encrypted${data.resource.group ? ` (group ${data.resource.group})` : ''}`,
          ]
        : []),
      ...(data.resource?.rootCid ? [`rootCid: ${data.resource.rootCid}`] : []),
      data.urls?.browser ?? data.urls?.piece,
    ].join('\n')
  },
  handler: () => import('../handlers/put.ts'),
})
