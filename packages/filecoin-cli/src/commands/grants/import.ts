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
 * `filecoin grants import`: validate and save one or more group key Grants
 * (`fgr1_…`) for the saved approved session key in `config.json`, completely
 * offline. Accepts positional argument(s), repeatable `--grant` flags, or
 * comma-separated Grants; omits `FILECOIN_GRANT` as an env fallback so an
 * ambient runtime override never bypasses the terminal paste prompt or writes
 * to `config.json`.
 */
export const importGrant = defineCommand({
  name: 'import',
  description:
    'Validate and save group key Grants (fgr1_…) for the saved session key',
  examples: [
    'filecoin grants import fgr1_…',
    'filecoin grants import --grant fgr1_…',
    'filecoin grants import',
  ],
  input: z.strictObject({
    grant: z
      .array(z.string())
      .optional()
      .describe(
        'Group key Grant(s) (fgr1_…, repeatable or comma-separated); omit in a terminal to paste at a prompt'
      ),
    network: account.network,
    sessionKey: account.sessionKey,
  }),
  positionals: ['grant'],
  env: { network: accountEnv.network, sessionKey: accountEnv.sessionKey },
  secrets: ['sessionKey'],
  output: grantsResult,
  errors: [
    ...STORAGE_ERRORS,
    ErrorCodes.authRequired,
    ErrorCodes.grantRefused,
    ErrorCodes.loginPending,
    ErrorCodes.sessionConflict,
  ],
  idempotent: true,
  human: (data) => formatSavedGrants(data.grants).join('\n'),
  handler: () => import('../../handlers/grants/import.ts'),
})
