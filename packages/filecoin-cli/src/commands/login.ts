import { defineCommand } from 'clipact'
import * as z from 'zod'
import { DEFAULT_KEY_NAME, SCOPE_IDS } from '../auth/scope-ids.ts'
import { LOGIN_ERRORS } from '../errors.ts'
import {
  account,
  accountEnv,
  formatSavedGrants,
  groupInput,
  savedGrantSummary,
} from './shared.ts'

/**
 * `filecoin login`: authorize a session key in the Filecoin Pay console. A human
 * waits for approval; an agent gets the approval link back as a
 * `login_pending` error and runs `filecoin login --check` once the user approves.
 * Flags left out keep the saved key's request. Passing additional `--scopes`, a
 * different `--name`, or updated `--days` updates the saved key in place; a new
 * key is generated only when no key is saved or every scope on chain has
 * expired.
 *
 * `--encrypt` (or `--group`) also asks the console for a group key Grant during
 * a new, pending, or re-authorized login, so the owner approves the key and
 * issues the Grant in one console visit. A human pastes the Grant at a prompt
 * once approved; an agent runs `filecoin login --check` and
 * `filecoin grants import` (or receives `grant_pending` if it re-runs
 * `login --encrypt` after approval). To add or renew a Grant on an
 * already-approved key whose scopes are live, use `filecoin grants request`.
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
    'filecoin login --network mainnet',
    'filecoin login --encrypt',
    'filecoin login --group photos/2026',
  ],
  input: z.strictObject({
    network: account.network,
    sessionKey: account.sessionKey,
    scopes: z
      .array(z.enum(SCOPE_IDS))
      .min(1)
      .optional()
      .describe(
        "Scopes to request (adds to a saved pending or live key, or pass live scopes to drop unapproved ones; default: the saved key's, else createDataSet, addPieces, schedulePieceRemovals)"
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
        'Also ask the console for a group key Grant during login, which encrypted puts and reads need'
      ),
    group: groupInput.describe(
      'Ask for a Grant of this group path only during login, not the whole group key; implies --encrypt'
    ),
  }),
  env: { network: accountEnv.network, sessionKey: accountEnv.sessionKey },
  secrets: ['sessionKey'],
  output: z.object({
    network: z.string(),
    sessionAddress: z.string().describe('Session key address, lowercase'),
    rootAddress: z.string().describe('Wallet that authorized it, lowercase'),
    scopes: z.array(z.enum(SCOPE_IDS)).describe('Granted scopes'),
    expiresAt: z.string().optional().describe('Earliest scope expiry'),
    encryption: z
      .object({
        groupKeyId: z.string().describe('Group key id (foc/gkid)'),
        grants: z.array(savedGrantSummary),
      })
      .optional()
      .describe('Group key Grants saved with the key'),
  }),
  errors: LOGIN_ERRORS,
  idempotent: true,
  human: (data) => {
    const lines = [
      `Logged in on ${data.network} as ${data.rootAddress} with ${data.scopes.join(', ')}${data.expiresAt ? ` until ${data.expiresAt}` : ''}.`,
      ...formatSavedGrants(data.encryption?.grants ?? []),
    ]
    return lines.join('\n')
  },
  handler: () => import('../handlers/login.ts'),
})
