import { defineCommand } from 'clipact'
import * as z from 'zod'
import { ErrorCodes, STORAGE_ERRORS } from '../../errors.ts'
import {
  account,
  accountEnv,
  formatSavedGrants,
  grantsResult,
} from '../shared.ts'

/**
 * `filecoin grants request`: ask the Filecoin Pay console for a group key
 * Grant for the saved approved session key, to enable encryption, add a group,
 * or reissue a Grant for the key's remaining lifetime. Always generates a
 * console setup link. A human pastes the Grant inline; an agent gets
 * `grant_pending` with the link and a `filecoin grants import` step.
 */
export const request = defineCommand({
  name: 'request',
  description:
    'Request a group key Grant from the Filecoin Pay console for the saved session key',
  examples: [
    'filecoin grants request',
    'filecoin grants request --group photos/2026',
    'filecoin grants request --network mainnet',
  ],
  input: z.strictObject({
    network: account.network,
    sessionKey: account.sessionKey,
    group: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Ask for a Grant of this group path only, not the whole group key'
      ),
    wait: z
      .boolean()
      .default(true)
      .describe(
        'Prompt for the Grant in a terminal; pass --no-wait to return the link without prompting (never for agents)'
      ),
    open: z
      .boolean()
      .default(true)
      .describe('Open the console page in a browser; never for agents'),
  }),
  env: { network: accountEnv.network, sessionKey: accountEnv.sessionKey },
  secrets: ['sessionKey'],
  output: grantsResult,
  errors: [
    ...STORAGE_ERRORS,
    ErrorCodes.authRequired,
    ErrorCodes.grantPending,
    ErrorCodes.grantRefused,
    ErrorCodes.loginPending,
    ErrorCodes.permissionDenied,
    ErrorCodes.sessionConflict,
    ErrorCodes.sessionExpired,
  ],
  idempotent: true,
  human: (data) => formatSavedGrants(data.grants).join('\n'),
  handler: () => import('../../handlers/grants/request.ts'),
})
