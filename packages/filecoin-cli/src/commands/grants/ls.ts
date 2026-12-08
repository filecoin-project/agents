import { defineCommand } from 'clipact'
import * as z from 'zod'
import { ErrorCodes, formatDisplayPath, STORAGE_ERRORS } from '../../errors.ts'
import {
  account,
  accountEnv,
  encryptionAccount,
  encryptionAccountEnv,
  formatGrantStatuses,
  grantStatusEntry,
} from '../shared.ts'

/**
 * `filecoin grants ls`: inspect the session key's group key Grants and any
 * pending Grant request locally, without making chain RPC calls.
 */
export const ls = defineCommand({
  name: 'ls',
  description:
    "List the session key's group key Grants and any pending Grant request",
  examples: [
    'filecoin grants ls',
    'filecoin grants ls --network mainnet',
    'filecoin grants ls --grant fgr1_…',
  ],
  input: z.strictObject({
    ...account,
    ...encryptionAccount,
  }),
  env: { ...accountEnv, ...encryptionAccountEnv },
  secrets: ['sessionKey'],
  output: z.object({
    network: z.string(),
    address: z.string().describe('Session key address'),
    rootAddress: z.string().describe('Wallet that authorized it'),
    source: z
      .enum(['input', 'config'])
      .optional()
      .describe(
        'Supplied via --grant or FILECOIN_GRANT, or saved with the session key; absent when no Grants are held'
      ),
    groupKeyId: z.string().optional().describe('Group key id (foc/gkid)'),
    grants: z.array(grantStatusEntry),
    pendingRequest: z
      .object({
        group: z
          .string()
          .optional()
          .describe('Requested group; absent for the whole group key'),
        url: z
          .string()
          .describe('Console setup link for the pending Grant request'),
      })
      .optional()
      .describe(
        'Grant requested from the console and not yet imported (config sessions only, when not overridden)'
      ),
  }),
  errors: [...STORAGE_ERRORS, ErrorCodes.authRequired, ErrorCodes.loginPending],
  readOnly: true,
  human: (data) => {
    const lines: string[] = []
    if (data.grants.length === 0) {
      lines.push(`No Grants on ${data.network}.`)
    } else {
      const id = data.groupKeyId ? ` (groupKeyId ${data.groupKeyId})` : ''
      lines.push(
        `grants (${data.source}) on ${data.network}${id}:`,
        ...formatGrantStatuses(data.grants)
      )
    }
    if (data.pendingRequest) {
      lines.push(
        `pending request: ${data.pendingRequest.group ? `group ${formatDisplayPath(data.pendingRequest.group)}` : 'group key'}`,
        `  issue at: ${data.pendingRequest.url}`
      )
    }
    return lines.join('\n')
  },
  handler: () => import('../../handlers/grants/ls.ts'),
})
