import { GrantError } from '@filecoin-project/encryption/errors'
import { splitGrants } from '@filecoin-project/encryption/grant'
import { defineHandler } from 'clipact'
import {
  askedNode,
  grantImportCommand,
  grantRefused,
  groupOf,
} from '../../auth/grants.ts'
import { prompts } from '../../auth/prompt.ts'
import { loginPending } from '../../auth/session.ts'
import {
  authorizeUrl,
  grantsResultOf,
  noKeyForGrant,
  saveGrants,
} from '../../auth/session-flow.ts'
import { importGrant } from '../../commands/grants/import.ts'
import { invalidInput } from '../../errors.ts'
import { appFor } from '../context.ts'

/**
 * Validate and save one or more group key Grants (`fgr1_…`) for the saved
 * approved session key completely offline (no chain RPCs). Requires an
 * approved session first; missing or pending sessions point to `filecoin login`.
 */
export default defineHandler(importGrant, async (ctx) => {
  const { input } = ctx
  if (input.sessionKey) {
    throw invalidInput(
      'FILECOIN_SESSION_KEY is set; unset it to import a Grant into the saved session.',
      'sessionKey'
    )
  }
  const app = await appFor(ctx, { includeGrant: false })
  const saved = app.config.get(`sessions.${app.network}`)
  if (!saved) throw noKeyForGrant(app.network)
  if (!saved.rootAddress) {
    throw loginPending(app.network, authorizeUrl(app, saved), {
      afterCheck: {
        by: 'agent',
        command: grantImportCommand(app.network),
        description: 'Import the Grant after the key is approved',
      },
    })
  }

  const human = ctx.mode.interactive && ctx.mode.agent === false
  let texts: string[]
  if (input.grant !== undefined) {
    texts = input.grant.flatMap((entry) => splitGrants(entry))
  } else if (human) {
    const pasted = await prompts.grant(ctx.signal)
    if (pasted === undefined || pasted.trim() === '') {
      throw invalidInput('No Grant was entered.', 'grant')
    }
    texts = splitGrants(pasted)
  } else {
    throw invalidInput(
      'Pass a Grant (fgr1_…) as an argument or with --grant.',
      'grant'
    )
  }
  if (texts.length === 0) {
    const node = askedNode(saved, '')
    throw grantRefused(
      new GrantError('no-grant', 'No Grant was provided.'),
      app.network,
      {
        group: node == null ? undefined : groupOf(node),
        scopes: saved.scopes,
      }
    )
  }
  const updated = await saveGrants(app, {
    approved: { ...saved, rootAddress: saved.rootAddress },
    texts,
    signal: ctx.signal,
  })
  return ctx.ok(grantsResultOf(app, updated))
})
