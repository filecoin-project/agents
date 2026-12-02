import { defineHandler, type Next } from 'clipact'
import type { Address } from 'viem'
import type { App } from '../app.ts'
import { buildRevokeUrl } from '../auth/login.ts'
import { logout } from '../commands/logout.ts'
import type { ForgottenKey } from '../config.ts'
import { appFor } from './context.ts'

/** The revoke link, expiry, and `next` step for a forgotten approved key. */
function revokeStep(app: App, key: ForgottenKey) {
  const revokeUrl = buildRevokeUrl({
    consoleUrl: app.consoleUrl,
    address: key.address as Address,
    network: app.network,
    tags: app.linkTags,
  })
  const expiresAt = key.expiresAt
    ? new Date(Number(key.expiresAt) * 1000).toISOString()
    : undefined
  const step: Next = {
    by: 'user',
    description: [
      `Open ${revokeUrl} and revoke session key ${key.address} with your wallet.`,
      'It stays valid on chain until you revoke it or its scopes expire.',
      ...(expiresAt ? [`The first scope expires at ${expiresAt}.`] : []),
    ].join(' '),
  }
  return {
    data: {
      address: key.address,
      revokeUrl,
      ...(expiresAt ? { expiresAt } : {}),
    },
    next: [step],
  }
}

/**
 * Forget the saved session key for the network. An approved key stays valid
 * on chain until it is revoked or its scopes expire, so the result carries
 * the console link that revokes it, as data and as a `by: "user"` step.
 * `logout` keeps the address of the approved key it forgot, without its
 * private key, so a second `logout` repeats the link. A pending key gets no
 * link.
 */
export default defineHandler(logout, async (ctx) => {
  const app = await appFor(ctx)
  const network = app.network
  const session = app.config.get(`sessions.${network}`)
  if (session) {
    app.config.delete(`sessions.${network}`)
    if (!session.rootAddress) {
      return ctx.ok({ network, removed: true, address: session.address })
    }
    const forgotten: ForgottenKey = {
      address: session.address,
      rootAddress: session.rootAddress,
      ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    }
    app.config.set(`forgotten.${network}`, forgotten)
    const { data, next } = revokeStep(app, forgotten)
    return ctx.ok({ network, removed: true, ...data }, { next })
  }
  const forgotten = app.config.get(`forgotten.${network}`)
  if (!forgotten) return ctx.ok({ network, removed: false })
  const { data, next } = revokeStep(app, forgotten)
  return ctx.ok({ network, removed: false, ...data }, { next })
})
