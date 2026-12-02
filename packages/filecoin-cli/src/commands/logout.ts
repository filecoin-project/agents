import { defineCommand } from 'clipact'
import * as z from 'zod'
import { STORAGE_ERRORS } from '../errors.ts'
import { account, accountEnv } from './shared.ts'

/** `filecoin logout`: forget the local session key for a network. */
export const logout = defineCommand({
  name: 'logout',
  description:
    'Forget the local session key (revoke it on-chain in the console)',
  examples: ['filecoin logout', 'filecoin logout --network mainnet'],
  input: z.strictObject({ network: account.network }),
  env: { network: accountEnv.network },
  output: z.object({
    network: z.string(),
    removed: z
      .boolean()
      .describe('False when no session key was saved for the network'),
    address: z
      .string()
      .optional()
      .describe('Forgotten session key address, or the last one forgotten'),
    revokeUrl: z
      .string()
      .optional()
      .describe('Console link that revokes the approved key on chain'),
    expiresAt: z
      .string()
      .optional()
      .describe('Earliest scope expiry of the approved key'),
  }),
  errors: [...STORAGE_ERRORS],
  idempotent: true,
  human: (data) => {
    const lines = data.removed
      ? [`Forgot session key ${data.address} on ${data.network}.`]
      : [`No session key on ${data.network}.`]
    if (data.revokeUrl) {
      const key = data.removed
        ? 'The key'
        : `The last forgotten key, ${data.address},`
      const expiry = data.expiresAt
        ? ` The first scope expires at ${data.expiresAt}.`
        : ''
      lines.push(
        `${key} stays valid on chain until you revoke it or its scopes expire.${expiry}`,
        `revoke at: ${data.revokeUrl}`
      )
    }
    return lines.join('\n')
  },
  handler: () => import('../handlers/logout.ts'),
})
