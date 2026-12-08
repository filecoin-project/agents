import { splitGrants } from '@filecoin-project/encryption/grant'
import { CliError, type Next } from 'clipact'
import { type Address, getAddress, isAddressEqual } from 'viem'
import type { App } from '../app.ts'
import type { StoredSession } from '../config.ts'
import { ErrorCodes, formatDisplayPath } from '../errors.ts'
import type { Network } from '../network.ts'
import {
  covers,
  encryptCommand,
  grantImportCommand,
  grantPending,
  groupOf,
  holdsGrant,
  openPastedGrant,
  type Retry,
  retryFor,
  withAddPieces,
  withGrants,
} from './grants.ts'
import { buildAuthorizeUrl, readScopes, type ScopeGrants } from './login.ts'
import { prompts } from './prompt.ts'
import { SCOPE_IDS } from './scope-ids.ts'
import { DEFAULT_SCOPES, isScopeId, type ScopeId } from './scopes.ts'
import { afterUserAgrees, loginCommand, notLoggedIn } from './session.ts'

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
  address: string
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
    address: session.address,
    rootAddress: session.rootAddress,
    groupKeyId: encryption.groupKeyId,
    grants: encryption.grants,
  }
}

/** Known scopes of a saved session; the defaults if it lists none. */
export function savedScopes(session: StoredSession): ScopeId[] {
  const scopes = session.scopes.filter(isScopeId)
  return scopes.length > 0 ? scopes : DEFAULT_SCOPES
}

/** The Filecoin Pay console setup link of a saved session. */
export function authorizeUrl(app: App, session: StoredSession): string {
  const scopes = savedScopes(session)
  return buildAuthorizeUrl({
    consoleUrl: app.consoleUrl,
    address: session.address as Address,
    // The console issues a Grant only when addPieces is in the link's scopes.
    // Derive it here instead of mutating session.scopes so login --check still
    // validates only the scopes the session originally requested.
    scopes: session.grantRequest ? (withAddPieces(scopes) ?? scopes) : scopes,
    network: app.network,
    name: session.name,
    days: session.days,
    grant: session.grantRequest,
    tags: app.linkTags,
  })
}

/** `session` with the owner and expiry of its approval. */
export function withApproval(
  session: StoredSession,
  grants: ScopeGrants & { root: Address }
): ApprovedSession {
  const expiresAt = grants.expiresAt?.toString()
  return {
    ...session,
    rootAddress: grants.root,
    ...(expiresAt ? { expiresAt } : {}),
  }
}

/**
 * Error returned when the saved session changed while a command ran, such as
 * when another terminal ran `filecoin login --fresh`. A Grant opens only
 * with the key it was made for, so nothing is saved over the new key.
 */
export function sessionChanged(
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
 * `address`, or when `root` is given and the saved key is approved by
 * another wallet.
 */
export function updateSession(
  app: App,
  address: string,
  change: (latest: StoredSession) => StoredSession,
  root?: Address
): StoredSession {
  let saved: StoredSession | undefined
  app.config.update((store) => {
    const latest = store.sessions?.[app.network]
    if (
      latest?.address !== address ||
      (root !== undefined &&
        latest.rootAddress !== undefined &&
        !isAddressEqual(latest.rootAddress as Address, root))
    ) {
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

/** Save the owner and expiry of an approved session and return it. */
export function saveApproval(
  app: App,
  address: string,
  grants: ScopeGrants & { root: Address }
): ApprovedSession {
  return updateSession(
    app,
    address,
    (latest) => withApproval(latest, grants),
    grants.root
  ) as ApprovedSession
}

/**
 * Every scope a session key holds on chain, requested or not. The owner can
 * change the request in the console, so a key can hold a scope its saved
 * request doesn't name.
 */
export async function heldScopes(
  app: App,
  root: Address,
  signer: Address
): Promise<ScopeId[]> {
  const { granted } = await readScopes({
    client: app.client,
    root,
    signer,
    scopes: SCOPE_IDS,
  })
  return granted
}

/**
 * The Grant node a `--fresh` step asks for: `node` when the scopes include
 * `addPieces`, since `--encrypt` refuses scopes without it.
 */
export function freshNode(
  scopes: readonly ScopeId[],
  node: string | undefined
): string | undefined {
  return scopes.includes('addPieces') ? node : undefined
}

/**
 * `next` steps that replace the saved key with `command`. The agent runs it
 * when the key holds no scope. A key that holds one keeps working, so the user
 * decides whether to give it up.
 */
export function replaceSteps(
  held: readonly ScopeId[],
  command: string,
  description: string
): Next[] {
  if (held.length === 0) return [{ by: 'agent', command, description }]
  return afterUserAgrees(
    `Decide whether to replace the saved session key, which still holds ${held.join(', ')}, with a new one the wallet owner approves`,
    command
  )
}

/** Options for {@link sessionExpired}. */
export type SessionExpiredOptions = {
  /** Step to `--fresh`, for a key that may still be pending on disk. */
  fresh?: boolean
  /** Explicit scopes to pass to `filecoin login` when they differ from saved ones. */
  scopes?: readonly ScopeId[] | undefined
  /** The Grant node the new key asks for. */
  node?: string | undefined
}

/**
 * Error returned when the saved key has expired for every scope it
 * requested. `filecoin login` then replaces it, so the user decides first
 * when the key still holds a scope it didn't request.
 */
export function sessionExpired(
  app: App,
  scopes: readonly ScopeId[],
  held: readonly ScopeId[],
  options: SessionExpiredOptions = {}
): CliError {
  return new CliError({
    code: ErrorCodes.sessionExpired,
    message: `The saved session key expired for: ${scopes.join(', ')}.`,
    details: { missing: scopes },
    next: replaceSteps(
      held,
      loginCommand({
        network: app.network,
        fresh: options.fresh,
        scopes: options.scopes,
        node: options.node,
      }),
      'Authorize a new session key with the same scopes'
    ),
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
        command: encryptCommand(network, group),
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
  /** Override `grant_refused` retry hints; defaults to per-Grant `retryFor`. */
  retry?: Retry | undefined
  /**
   * The prompt's console link and the Grant node it asked for. A pasted
   * Grant answers that request, so a Grant that doesn't is still saved, and
   * the command throws `grant_pending` with this link.
   */
  prompt?:
    | { url: string; asked: string; requireFresh?: boolean | undefined }
    | undefined
  /** Abort signal checked before opening Grants and before writing `config.json`. */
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
  const { approved, texts, prompt, signal } = options
  signal?.throwIfAborted()
  const root = getAddress(approved.rootAddress)
  const opened = await Promise.all(
    texts.map((text) =>
      openPastedGrant({
        app,
        session: approved,
        text,
        retry: options.retry ?? retryFor(approved, text),
        checkPinned: texts.length === 1,
      })
    )
  )
  signal?.throwIfAborted()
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
  let savedNodes: string[] = []
  let freshAnswered = false
  let alreadyCleared = false
  const session = updateSession(
    app,
    approved.address,
    (latest) => {
      alreadyCleared = latest.grantRequest === undefined
      const merged = withGrants(
        latest,
        opened,
        app.network,
        (item) => options.retry ?? retryFor(approved, item.grant.text)
      )
      savedNodes = merged.saved.map((g) => g.node)
      freshAnswered =
        prompt !== undefined &&
        merged.saved.some(
          (g) => covers(g.node, prompt.asked) || covers(prompt.asked, g.node)
        )
      return merged.session
    },
    root
  ) as ApprovedSession
  if (prompt) {
    const { asked } = prompt
    const answered = prompt.requireFresh
      ? freshAnswered || (alreadyCleared && holdsGrant(session, asked))
      : holdsGrant(session, asked) || freshAnswered
    if (!answered) {
      const name = (n: string) => {
        const g = groupOf(n)
        return g == null ? 'the group key' : `group ${formatDisplayPath(g)}`
      }
      const list = (nodes: readonly string[]) =>
        [...new Set(nodes.map(name))].join(', ')
      const one = opened.length === 1
      const message =
        savedNodes.length === 0
          ? `${one ? 'That Grant' : 'Those Grants'} for ${list(opened.map(({ grant }) => grant.node))} ${one ? 'is' : 'are'} already saved or ${one ? 'expires' : 'expire'} earlier than the saved Grant; this request still waits for a newly issued Grant for ${name(asked)}.`
          : `Saved the pasted ${savedNodes.length === 1 ? 'Grant' : 'Grants'} for ${list(savedNodes)}, but this request asked for ${name(asked)} and still waits for that Grant.`
      throw grantPending(app.network, prompt.url, message)
    }
  }
  return session
}

/** Options for {@link awaitGrant}. */
export type AwaitGrantOptions = {
  app: App
  session: ApprovedSession
  /** The console link that issues the Grant. */
  url: string
  /** The Grant node `url` asks for. */
  asked: string
  /** Prompt for the Grant; otherwise throw `grant_pending` with the link. */
  prompt: boolean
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
  const text = await prompts.grant(options.signal)
  if (text === undefined || text.trim() === '') throw pending()
  const texts = splitGrants(text)
  if (texts.length === 0) throw pending()
  return saveGrants(app, {
    approved: session,
    texts,
    retry: { node: () => asked, scopes: session.scopes },
    prompt: { url, asked, requireFresh },
    signal: options.signal,
  })
}
