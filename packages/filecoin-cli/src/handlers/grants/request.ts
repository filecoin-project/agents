import { CliError, defineHandler } from 'clipact'
import { getAddress, type Hex } from 'viem'
import {
  checkGroupInput,
  encryptCommand,
  grantRequestCommand,
  nodeOf,
  requestGrant,
  withAddPieces,
} from '../../auth/grants.ts'
import { classifyScopes, readExpirations } from '../../auth/login.ts'
import { openBrowser } from '../../auth/open-browser.ts'
import { SCOPE_IDS } from '../../auth/scope-ids.ts'
import { loginCommand, loginPending } from '../../auth/session.ts'
import {
  authorizeUrl,
  awaitGrant,
  grantsResultOf,
  noKeyForGrant,
  replaceSteps,
  savedScopes,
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

  const root = getAddress(saved.rootAddress)
  const signer = getAddress(saved.address)
  const expirations = await readExpirations({
    client: app.client,
    root,
    signer,
  })
  const keyScopes = savedScopes(saved)
  const held = classifyScopes(SCOPE_IDS, expirations).granted
  const addPiecesLive = held.includes('addPieces')
  const scopesWithAddPieces = withAddPieces(keyScopes)

  if (!addPiecesLive && scopesWithAddPieces) {
    if (held.length === 0) {
      throw sessionExpired(app, keyScopes, held, {
        fresh: true,
        scopes: scopesWithAddPieces,
        node,
      })
    }
    const command = encryptCommand(app.network, group, {
      fresh: true,
      scopes: scopesWithAddPieces,
    })
    throw new CliError({
      code: ErrorCodes.permissionDenied,
      message:
        'The saved session key lacks addPieces: the Filecoin Pay console issues a Grant only to a key that can add pieces.',
      details: { missing: ['addPieces'] },
      next: replaceSteps(
        held,
        command,
        'Start a new login with addPieces and ask for a Grant'
      ),
    })
  }
  const effectiveScopes = scopesWithAddPieces ?? keyScopes
  const keyGrants = classifyScopes(effectiveScopes, expirations)
  if (keyGrants.granted.length === 0) {
    throw sessionExpired(app, effectiveScopes, held, {
      fresh: true,
      scopes: scopesWithAddPieces,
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
          scopes: scopesWithAddPieces,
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
  const latest = updateSession(
    app,
    saved.address,
    (current) => ({ ...current, grantRequest }),
    root
  )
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
