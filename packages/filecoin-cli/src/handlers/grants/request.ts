import { CliError, defineHandler } from 'clipact'
import { getAddress, type Hex } from 'viem'
import {
  checkGroupInput,
  grantRequestCommand,
  nodeOf,
  requestGrant,
} from '../../auth/grants.ts'
import { classifyScopes, readExpirations } from '../../auth/login.ts'
import { openBrowser } from '../../auth/open-browser.ts'
import { SCOPE_IDS } from '../../auth/scope-ids.ts'
import type { ScopeId } from '../../auth/scopes.ts'
import {
  authorizeUrl,
  loginCommand,
  loginPending,
  replaceSteps,
  savedScopes,
} from '../../auth/session.ts'
import {
  awaitGrant,
  grantsResultOf,
  noKeyForGrant,
  sessionExpired,
  updateSession,
} from '../../auth/session-flow.ts'
import { request } from '../../commands/grants/request.ts'
import { ErrorCodes, invalidInput } from '../../errors.ts'
import { appFor } from '../context.ts'

/**
 * Request a group key Grant from the Filecoin Pay console for an already
 * approved saved session key. Verifies on chain that the key's saved scopes
 * (including `addPieces`) are live, because `/console/setup` refuses Grant
 * links otherwise, then saves `grantRequest` and prints or opens the link.
 */
export default defineHandler(request, async (ctx) => {
  const { input } = ctx
  if (input.sessionKey) {
    throw invalidInput(
      'FILECOIN_SESSION_KEY is set; unset it to request a Grant for a saved session key.',
      'sessionKey'
    )
  }
  const group = input.group == null ? undefined : checkGroupInput(input.group)
  const node = nodeOf(group)
  const app = await appFor(ctx)
  const saved = app.config.get(`sessions.${app.network}`)
  if (!saved) throw noKeyForGrant(app.network, group)
  if (!saved.rootAddress) {
    const url = authorizeUrl(app, saved)
    if (saved.grantRequest?.node === node) {
      throw loginPending(app.network, url, { grant: true })
    }
    throw loginPending(app.network, url, {
      afterCheck: {
        by: 'agent',
        command: grantRequestCommand(app.network, group),
        description: 'Request the Grant after the key is approved',
      },
    })
  }

  const expirations = await readExpirations({
    client: app.client,
    root: getAddress(saved.rootAddress),
    signer: getAddress(saved.address),
  })
  const keyScopes = savedScopes(saved)
  const required: ScopeId[] = keyScopes.includes('addPieces')
    ? keyScopes
    : [...keyScopes, 'addPieces']
  const freshScopes = keyScopes.includes('addPieces') ? undefined : required
  const held = classifyScopes(SCOPE_IDS, expirations).granted
  const keyGrants = classifyScopes(required, expirations)
  if (keyGrants.granted.length === 0) {
    throw sessionExpired(app, required, held, {
      fresh: true,
      scopes: freshScopes,
      node,
    })
  }
  if (keyGrants.missing.length > 0) {
    throw new CliError({
      code: ErrorCodes.permissionDenied,
      message: `The session key is missing required scopes: ${keyGrants.missing.join(', ')}.`,
      details: { missing: keyGrants.missing },
      next: replaceSteps(
        held,
        loginCommand({
          network: app.network,
          fresh: true,
          scopes: freshScopes,
          node,
        }),
        'Start a new login and approve every requested scope'
      ),
    })
  }

  const grantRequest =
    saved.grantRequest?.node === node
      ? saved.grantRequest
      : await requestGrant(saved.privateKey as Hex, group)
  ctx.signal.throwIfAborted()
  const latest = updateSession(app, saved.address, (current) => ({
    ...current,
    grantRequest,
  }))
  const asking = { ...latest, rootAddress: saved.rootAddress }
  const url = authorizeUrl(app, asking)
  const human = ctx.mode.interactive && ctx.mode.agent === false
  const prompt = input.wait && human
  if (prompt) {
    ctx.log(`Issue the Grant in your browser:\n  ${url}`)
    if (input.open) openBrowser(url)
  }
  const updated = await awaitGrant({
    app,
    session: asking,
    url,
    asked: node,
    prompt,
    requireFresh: true,
    signal: ctx.signal,
  })
  return ctx.ok(grantsResultOf(app, updated))
})
