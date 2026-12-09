import { defineHandler } from 'clipact'
import { privateKeyToAccount } from 'viem/accounts'
import { describeGrants, groupOf } from '../../auth/grants.ts'
import { grantUrl, resolveCredentials } from '../../auth/session.ts'
import { noKeyForGrant } from '../../auth/session-flow.ts'
import { ls } from '../../commands/grants/ls.ts'
import { appFor } from '../context.ts'

/**
 * List the active session's group key Grants and any pending Grant request
 * completely offline: opens Grants locally without chain RPCs or state.db.
 */
export default defineHandler(ls, async (ctx) => {
  const app = await appFor(ctx)
  const credentials = resolveCredentials(app)
  if (!credentials) throw noKeyForGrant(app.network)
  const address = privateKeyToAccount(credentials.privateKey).address
  const status = await describeGrants(app, credentials)
  const saved =
    credentials.source === 'config' && status?.source !== 'input'
      ? app.config.get(`sessions.${app.network}`)
      : undefined
  const pendingRequest = saved?.grantRequest
    ? (() => {
        const group = groupOf(saved.grantRequest.node)
        return {
          ...(group == null ? {} : { group }),
          url: grantUrl(app, saved),
        }
      })()
    : undefined
  return ctx.ok({
    network: app.network,
    sessionAddress: address.toLowerCase(),
    rootAddress: credentials.rootAddress.toLowerCase(),
    ...(status?.source ? { source: status.source } : {}),
    ...(status?.groupKeyId ? { groupKeyId: status.groupKeyId } : {}),
    grants: status?.grants ?? [],
    ...(pendingRequest ? { pendingRequest } : {}),
  })
})
