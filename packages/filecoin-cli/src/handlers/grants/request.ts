import { defineHandler } from 'clipact'
import type { Hex } from 'viem'
import {
  checkGroupInput,
  grantRequestCommand,
  nodeOf,
  requestGrant,
} from '../../auth/grants.ts'
import { openBrowser } from '../../auth/open-browser.ts'
import { authorizeUrl, grantUrl, loginPending } from '../../auth/session.ts'
import {
  awaitGrant,
  grantsResultOf,
  noKeyForGrant,
  updateSession,
} from '../../auth/session-flow.ts'
import { request } from '../../commands/grants/request.ts'
import { invalidInput } from '../../errors.ts'
import { appFor } from '../context.ts'

/**
 * Request a group key Grant from the Filecoin Pay console for an already
 * approved saved session key completely offline (no chain RPCs). Saves
 * `grantRequest` and builds a Grant-only `/console/setup` link (omitting
 * `scopes` so the console goes straight to Grant issuance).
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
  const url = grantUrl(app, asking)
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
    prompt: prompt ? ctx.prompt : undefined,
    requireFresh: true,
    signal: ctx.signal,
  })
  return ctx.ok(grantsResultOf(app, updated))
})
