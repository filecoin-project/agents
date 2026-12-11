import { splitGrants } from '@filecoin-project/encryption/grant'
import { CliError, type PromptOptions } from 'clipact'
import type { Address } from 'viem'
import type { App } from '../app.ts'
import type { StoredSession } from '../config.ts'
import { ErrorCodes, formatDisplayPath } from '../errors.ts'
import type { Network } from '../network.ts'
import {
  covers,
  grantPending,
  groupOf,
  holdsGrant,
  nodeOf,
  openPastedGrant,
  withGrants,
} from './grants.ts'
import type { ScopeGrants } from './login.ts'
import type { ScopeId } from './scopes.ts'
import {
  grantImportCommand,
  loginCommand,
  notLoggedIn,
  savedScopes,
} from './session.ts'

/**
 * Shared session-store and Grant-save helpers used by `filecoin login`,
 * `filecoin grants ls`, `filecoin grants request`, and `filecoin grants import`.
 *
 * @module
 */

/** The Grants of a completed login, as its result reports them. */
export type EncryptionResult = {
  groupKeyId: string
  grants: { group?: string; expiresAt: string }[]
}

/** Result of `filecoin grants request` and `filecoin grants import`. */
export type GrantsCommandResult = {
  network: string
  /** Lowercase session key address. */
  sessionAddress: string
  /** Lowercase address of the wallet that authorized the key. */
  rootAddress: string
  groupKeyId: string
  grants: { group?: string; expiresAt: string }[]
}

/** An approved session saved in `config.json`. */
export type ApprovedSession = StoredSession & { rootAddress: string }

/** The Grants saved with a session, for command results. */
export function encryptionOf(
  session: StoredSession
): EncryptionResult | undefined {
  if (!(session.groupKeyId && session.grants?.length)) return undefined
  return {
    groupKeyId: session.groupKeyId,
    grants: session.grants.map((grant) => {
      const group = groupOf(grant.node)
      return {
        ...(group == null ? {} : { group }),
        expiresAt: grant.expiresAt,
      }
    }),
  }
}

/** Build the result of `filecoin grants request` or `filecoin grants import`. */
export function grantsResultOf(
  app: App,
  session: ApprovedSession
): GrantsCommandResult {
  const encryption = encryptionOf(session)
  if (!encryption) {
    throw new Error('Expected saved Grants on session.')
  }
  return {
    network: app.network,
    sessionAddress: session.address.toLowerCase(),
    rootAddress: session.rootAddress.toLowerCase(),
    groupKeyId: encryption.groupKeyId,
    grants: encryption.grants,
  }
}

/**
 * Error returned when the saved session changed while a command ran, such as
 * when another terminal ran `filecoin logout` and `filecoin login`. A Grant
 * opens only with the key it was made for, so nothing is saved over the new key.
 */
function sessionChanged(
  app: App,
  current: StoredSession | undefined
): CliError {
  if (!current) return notLoggedIn(app.network)
  return new CliError({
    code: ErrorCodes.sessionConflict,
    message: `The saved session key for ${app.network} changed while this command ran, so nothing was saved.`,
    details: {
      address: current.address,
      state: current.rootAddress ? 'approved' : 'pending',
      scopes: savedScopes(current),
    },
    next: [
      {
        by: 'agent',
        command: loginCommand({ network: app.network, check: true }),
        description: 'Confirm the saved key as it is now',
      },
    ],
  })
}

/**
 * Change the saved session of key `address` in one locked read and write of
 * `config.json`, so no other `filecoin` process writes between them, and
 * return it. Every write to a key that is already saved goes through here
 * and changes only its own fields, so it never undoes a Grant that another
 * process imported meanwhile. Also drops the record of the key `logout` last
 * forgot, as `saveSession` does. Throws `auth_required` or
 * `session_conflict`, saving nothing, when the saved key is no longer
 * `address`.
 */
export function updateSession(
  app: App,
  address: string,
  change: (latest: StoredSession) => StoredSession
): StoredSession {
  let saved: StoredSession | undefined
  app.config.update((store) => {
    const latest = store.sessions?.[app.network]
    if (latest?.address !== address) {
      throw sessionChanged(app, latest)
    }
    saved = change(latest)
    const { [app.network]: _, ...forgotten } = store.forgotten ?? {}
    return {
      ...store,
      sessions: { ...store.sessions, [app.network]: saved },
      forgotten,
    }
  })
  return saved as StoredSession
}

/** Save the owner, expiry, and optional updated scopes of an approved session. */
export function saveApproval(
  app: App,
  address: string,
  grants: ScopeGrants & { root: Address },
  scopes?: readonly ScopeId[]
): ApprovedSession {
  const expiresAt = grants.expiresAt?.toString()
  return updateSession(app, address, (latest) => ({
    ...latest,
    ...(scopes ? { scopes: [...scopes] } : {}),
    rootAddress: grants.root,
    ...(expiresAt ? { expiresAt } : {}),
  })) as ApprovedSession
}

/**
 * Error returned when the saved key has expired for every scope it
 * requested. `filecoin login` re-authorizes the same key if live scopes remain,
 * or creates a new key when every scope on chain has expired.
 */
export function sessionExpired(app: App, scopes: readonly ScopeId[]): CliError {
  return new CliError({
    code: ErrorCodes.sessionExpired,
    message: `The saved session key expired for: ${scopes.join(', ')}.`,
    details: { missing: scopes },
    next: [
      {
        by: 'agent',
        command: loginCommand({ network: app.network }),
        description:
          'Start a login with the same scopes, then relay the approval link it returns to the user',
      },
    ],
  })
}

/**
 * Error returned by `filecoin grants request` or `filecoin grants import` when
 * no session key is saved: a Grant opens only with the key it was made for,
 * so the agent starts a login that asks for one in one console visit.
 */
export function noKeyForGrant(network: Network, group?: string): CliError {
  return new CliError({
    code: ErrorCodes.authRequired,
    message:
      'No session key for this network; a Grant opens only with the session key it was made for.',
    next: [
      {
        by: 'agent',
        command: loginCommand({ network, node: nodeOf(group) }),
        description:
          'Start a login that asks for a Grant, then relay the approval link it returns to the user',
      },
    ],
  })
}

/** Options for {@link saveGrants}. */
export type SaveGrantsOptions = {
  /** The approved session the Grants are for. */
  approved: ApprovedSession
  /** The Grant texts to validate and save (all-or-nothing). */
  texts: readonly string[]
  /** Explicit group to include in a `grant_refused` retry hint. */
  group?: string | undefined
  /**
   * The prompt's console link and the Grant node it asked for. A pasted
   * Grant answers that request, so a Grant that doesn't is still saved, and
   * the command throws `grant_pending` with this link.
   */
  prompt?:
    | { url: string; asked: string; requireFresh?: boolean | undefined }
    | undefined
  /** Abort signal checked before writing `config.json`. */
  signal?: AbortSignal | undefined
}

/**
 * Validate and open one or more Grants locally against an approved session,
 * then merge them into `config.json` in one locked read-modify-write. Makes
 * no chain RPC calls. Validation is all-or-nothing: if any Grant fails or
 * two Grants disagree on `groupKeyId`, nothing is saved and `grant_refused`
 * is thrown.
 */
export async function saveGrants(
  app: App,
  options: SaveGrantsOptions
): Promise<ApprovedSession> {
  const { approved, texts, group, prompt, signal } = options
  const opened = await Promise.all(
    texts.map((text) =>
      openPastedGrant({
        app,
        session: approved,
        text,
        group,
        checkPinned: texts.length === 1,
      })
    )
  )
  const groupKeyIds = new Set(opened.map((item) => item.info.groupKeyId))
  if (groupKeyIds.size > 1) {
    throw new CliError({
      code: ErrorCodes.grantRefused,
      message:
        'These Grants are for more than one group key; import Grants of one group key.',
      details: { reason: 'wrong-group-key' },
      next: [
        {
          by: 'user',
          description: 'Choose Grants of a single group key to import',
        },
        {
          by: 'agent',
          command: grantImportCommand(app.network),
          description: 'Import Grants of one group key',
        },
      ],
    })
  }
  signal?.throwIfAborted()
  let freshAnswered = false
  const session = updateSession(app, approved.address, (latest) => {
    const merged = withGrants(latest, opened, app.network, group)
    freshAnswered =
      prompt !== undefined &&
      merged.saved.some(
        (g) => covers(g.node, prompt.asked) || covers(prompt.asked, g.node)
      )
    return merged.session
  }) as ApprovedSession
  if (prompt) {
    const { asked } = prompt
    const answered = prompt.requireFresh
      ? freshAnswered
      : holdsGrant(session, asked) || freshAnswered
    if (!answered) {
      const label = (n: string) => {
        const g = groupOf(n)
        return g == null ? 'the group key' : `group ${formatDisplayPath(g)}`
      }
      const pasted = [
        ...new Set(opened.map(({ grant }) => label(grant.node))),
      ].join(', ')
      throw grantPending(
        app.network,
        prompt.url,
        `The pasted Grant (${pasted}) does not answer this request for ${label(asked)}; the request still waits for that Grant.`
      )
    }
  }
  return session
}

/** Prompt shown to an interactive human when pasting a Grant from the console. */
export const GRANT_PROMPT = 'Paste the Grant (fgr1_…) the console shows: '

/** Options for {@link awaitGrant}. */
export type AwaitGrantOptions = {
  app: App
  session: ApprovedSession
  /** The console link that issues the Grant. */
  url: string
  /** The Grant node `url` asks for. */
  asked: string
  /**
   * Prompt function (`ctx.prompt`) when the caller should prompt for the Grant;
   * omit to throw `grant_pending` with the link without prompting.
   */
  prompt?:
    | ((
        message: string,
        options?: PromptOptions
      ) => Promise<string | undefined>)
    | undefined
  /** Require the pasted Grant itself to answer `asked` (even if an older live Grant exists). */
  requireFresh?: boolean | undefined
  signal: AbortSignal
}

/**
 * Collect the Grant an approved session asked for: a human pastes it at a
 * terminal prompt; anyone else (or a prompt closed without input, such as
 * Ctrl+D) gets `grant_pending` with the console link and a
 * `filecoin grants import` next step.
 */
export async function awaitGrant(
  options: AwaitGrantOptions
): Promise<ApprovedSession> {
  const { app, session, url, asked, requireFresh } = options
  const pending = () => grantPending(app.network, url)
  if (!options.prompt) throw pending()
  const text = await options.prompt(GRANT_PROMPT)
  if (text === undefined || text.trim() === '') throw pending()
  const texts = splitGrants(text)
  if (texts.length === 0) throw pending()
  return saveGrants(app, {
    approved: session,
    texts,
    group: groupOf(asked),
    prompt: { url, asked, requireFresh },
    signal: options.signal,
  })
}
