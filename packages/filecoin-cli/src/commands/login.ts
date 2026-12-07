import { defineCommand } from 'clipact'
import * as z from 'zod'
import { DEFAULT_KEY_NAME, SCOPE_IDS } from '../auth/scope-ids.ts'
import { ErrorCodes, STORAGE_ERRORS } from '../errors.ts'
import { account, accountEnv, encryptionAccountEnv } from './shared.ts'

/**
 * `filecoin login`: authorize a session key in the Filecoin Pay console. A human
 * waits for approval; an agent gets the approval link back as a
 * `login_pending` error and runs `filecoin login --check` once the user approves.
 * Flags left out keep the saved key's request, and only `--fresh` replaces a
 * key that is pending or still valid.
 *
 * `--encrypt` (or `--group`) also asks the console for a group key Grant,
 * which `put --encrypt` needs. The owner copies the Grant the console shows
 * (`fgr1_…`): a human pastes it at a prompt, and an agent passes it back in
 * `FILECOIN_GRANT`. An approved key asks for a Grant without `--fresh`.
 *
 * @see ../../../../docs/filecoin/encryption.md#what-the-cli-has-to-match
 */
export const login = defineCommand({
  name: 'login',
  description: 'Authorize a session key in the Filecoin Pay console',
  examples: [
    'filecoin login',
    'filecoin login --scopes createDataSet --scopes addPieces',
    'filecoin login --check',
    'filecoin login --name "filecoin on laptop" --days 7',
    'filecoin login --network mainnet --fresh',
    'filecoin login --encrypt',
    'filecoin login --group photos/2026',
    'FILECOIN_GRANT=fgr1_… filecoin login',
  ],
  input: z.strictObject({
    network: account.network,
    sessionKey: account.sessionKey,
    scopes: z
      .array(z.enum(SCOPE_IDS))
      .min(1)
      .optional()
      .describe(
        "Scopes to request (default: the saved key's, else createDataSet, addPieces, schedulePieceRemovals)"
      ),
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        `Key name the owner sees, recorded on chain (default: the saved key's, else ${DEFAULT_KEY_NAME})`
      ),
    days: z
      .number()
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe(
        "Days until the approval expires (default: the saved key's, else 30)"
      ),
    wait: z
      .boolean()
      .optional()
      .describe('Wait for approval (default: only when a human is present)'),
    open: z
      .boolean()
      .default(true)
      .describe('Open the approval page in a browser; never for agents'),
    fresh: z
      .boolean()
      .default(false)
      .describe('Generate a new key, replacing a pending or valid saved key'),
    check: z
      .boolean()
      .default(false)
      .describe('Only confirm the saved key; never generate a new one'),
    timeout: z
      .number()
      .int()
      .min(1)
      .default(600)
      .describe('Seconds to wait for approval'),
    encrypt: z
      .boolean()
      .default(false)
      .describe(
        'Also ask the console for a group key Grant, which put --encrypt needs'
      ),
    group: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Ask for a Grant of this group path only, not the whole group key; implies --encrypt'
      ),
    grant: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Import the Grant (fgr1_…) the console showed and confirm the saved key; read only from FILECOIN_GRANT'
      ),
  }),
  env: {
    network: accountEnv.network,
    sessionKey: accountEnv.sessionKey,
    ...encryptionAccountEnv,
  },
  secrets: ['sessionKey', 'grant'],
  output: z.object({
    network: z.string(),
    address: z.string().describe('Session key address'),
    rootAddress: z.string().describe('Wallet that authorized it'),
    scopes: z.array(z.enum(SCOPE_IDS)).describe('Granted scopes'),
    expiresAt: z.string().optional().describe('Earliest scope expiry'),
    encryption: z
      .object({
        groupKeyId: z.string().describe('Group key id (foc/gkid)'),
        grants: z.array(
          z.object({
            group: z
              .string()
              .optional()
              .describe('Group it opens; absent for the whole group key'),
            expiresAt: z.string(),
          })
        ),
      })
      .optional()
      .describe('Group key Grants saved with the key'),
  }),
  errors: [
    ...STORAGE_ERRORS,
    ErrorCodes.authRequired,
    ErrorCodes.grantRefused,
    ErrorCodes.loginPending,
    ErrorCodes.permissionDenied,
    ErrorCodes.sessionConflict,
    ErrorCodes.sessionExpired,
  ],
  idempotent: true,
  human: (data) => {
    const lines = [
      `Logged in on ${data.network} as ${data.rootAddress} with ${data.scopes.join(', ')}${data.expiresAt ? ` until ${data.expiresAt}` : ''}.`,
    ]
    for (const grant of data.encryption?.grants ?? []) {
      lines.push(
        `Grant for ${grant.group ? `group ${grant.group}` : 'the whole group key'} until ${grant.expiresAt}.`
      )
    }
    return lines.join('\n')
  },
  handler: () => import('../handlers/login.ts'),
})
