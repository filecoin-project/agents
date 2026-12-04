import { CliError, defineHandler, type Next } from 'clipact'
import { type Address, getAddress, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getBlockNumber } from 'viem/actions'
import type { App } from '../app.ts'
import {
  askedGroup,
  checkGroupInput,
  encryptCommand,
  groupOf,
  holdsGrant,
  nodeOf,
  openPastedGrant,
  precheck,
  requestGrant,
  widestNode,
  withGrant,
} from '../auth/grants.ts'
import {
  buildAuthorizeUrl,
  checkAuthorization,
  readScopes,
  type ScopeGrants,
  waitForAuthorization,
} from '../auth/login.ts'
import { openBrowser } from '../auth/open-browser.ts'
import { prompts } from '../auth/prompt.ts'
import { DEFAULT_KEY_NAME, SCOPE_IDS } from '../auth/scope-ids.ts'
import { DEFAULT_SCOPES, isScopeId, type ScopeId } from '../auth/scopes.ts'
import {
  afterUserAgrees,
  loginCommand,
  loginPending,
  notLoggedIn,
} from '../auth/session.ts'
import { login } from '../commands/login.ts'
import { type StoredSession, saveSession } from '../config.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import { appFor } from './context.ts'

/** The Grants of a completed login, as its result reports them. */
type EncryptionResult = {
  groupKeyId: string
  grants: { group?: string; expiresAt: string }[]
}

/** Result of a completed login. */
type LoginResult = {
  network: string
  address: string
  rootAddress: string
  scopes: ScopeId[]
  expiresAt?: string
  encryption?: EncryptionResult
}

/** An approved session. */
type ApprovedSession = StoredSession & { rootAddress: string }

/** The Grants saved with a session, for the login result. */
function encryptionOf(session: StoredSession): EncryptionResult | undefined {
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

/** Known scopes of a saved session; the defaults if it lists none. */
function savedScopes(session: StoredSession): ScopeId[] {
  const scopes = session.scopes.filter(isScopeId)
  return scopes.length > 0 ? scopes : DEFAULT_SCOPES
}

/** The approval link of a saved session. */
function authorizeUrl(app: App, session: StoredSession): string {
  return buildAuthorizeUrl({
    consoleUrl: app.consoleUrl,
    address: session.address as Address,
    scopes: savedScopes(session),
    network: app.network,
    name: session.name,
    days: session.days,
    grant: session.grantRequest,
    tags: app.linkTags,
  })
}

/** `session` with the owner and expiry of its approval. */
function withApproval(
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

/** Save the owner and expiry of an approved session and return it. */
function saveApproval(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address }
): ApprovedSession {
  const approved = withApproval(session, grants)
  saveSession(app.config, app.network, approved)
  return approved
}

/**
 * Change the saved session of key `address` in one locked read and write of
 * `config.json`, so no other `filecoin` process writes between them. Also
 * drops the record of the key `logout` last forgot, as `saveSession` does.
 * Throws `auth_required` or `session_conflict`, saving nothing, when the
 * saved key is no longer `address`.
 */
function updateSession(
  app: App,
  address: string,
  change: (latest: StoredSession) => StoredSession
): StoredSession {
  let saved: StoredSession | undefined
  app.config.update((store) => {
    const latest = store.sessions?.[app.network]
    if (latest?.address !== address) throw sessionChanged(app, latest)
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

/**
 * Every scope a session key holds on chain, requested or not. The owner can
 * change the request in the console, so a key can hold a scope its saved
 * request doesn't name.
 */
async function heldScopes(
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
 * `next` steps that replace the saved key with `command`. The agent runs it
 * when the key holds no scope. A key that holds one keeps working, so the user
 * decides whether to give it up.
 */
function replaceSteps(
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

/**
 * Save an approved session. Returns the result when every requested scope
 * was granted; throws `permission_denied` with the missing scopes when some
 * were not.
 */
function finishLogin(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address }
): Promise<LoginResult> {
  saveApproval(app, session, grants)
  return loginResult(app, session, grants)
}

/**
 * The result of an approved session that is already saved. Throws
 * `permission_denied` with the missing scopes when some were not granted.
 */
async function loginResult(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address }
): Promise<LoginResult> {
  if (grants.missing.length > 0) {
    const held = await heldScopes(app, grants.root, getAddress(session.address))
    throw new CliError({
      code: ErrorCodes.permissionDenied,
      message: `The wallet owner did not grant: ${grants.missing.join(', ')}.`,
      details: { missing: grants.missing },
      next: replaceSteps(
        held,
        loginCommand({ network: app.network, fresh: true }),
        'Start a new login and approve every requested scope'
      ),
    })
  }
  const encryption = encryptionOf(session)
  return {
    network: app.network,
    address: session.address,
    rootAddress: grants.root,
    scopes: grants.granted,
    ...(grants.expiresAt
      ? { expiresAt: new Date(Number(grants.expiresAt) * 1000).toISOString() }
      : {}),
    ...(encryption ? { encryption } : {}),
  }
}

/**
 * Error returned when the saved session changed while a login waited for a
 * Grant, such as when another terminal ran `filecoin logout` or
 * `filecoin login --fresh`. The Grant opens only with the key it was made
 * for, so it isn't saved over the new state.
 */
function sessionChanged(
  app: App,
  current: StoredSession | undefined
): CliError {
  if (!current) return notLoggedIn(app.network)
  return new CliError({
    code: ErrorCodes.sessionConflict,
    message: `The saved session key for ${app.network} changed while this login waited for the Grant, so the Grant wasn't saved.`,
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

/** Options for {@link finishWithGrant}. */
type FinishWithGrantOptions = {
  /** The approved session, as this login last read it. */
  approved: ApprovedSession
  /** The Grant as pasted. */
  text: string
  /**
   * The key's saved scopes as just read from the chain. Left out after a
   * paste, which can come long after the approval check, so they are read
   * again.
   */
  grants?: ScopeGrants | undefined
  /** The group the login asked for, for the `grant_refused` next step. */
  group?: string | undefined
  /**
   * The prompt's console link. A pasted Grant answers the one request the
   * prompt showed, so a Grant for an unrelated group is saved, and the login
   * stays `login_pending` with this link. `--grant` imports any group.
   */
  url?: string | undefined
}

/**
 * Check the key's scopes, import a pasted Grant, and save the session once.
 * A key that holds none of its scopes is `session_expired`, and one the
 * owner approved with fewer scopes is `permission_denied`; neither saves the
 * Grant. The save is one locked read and write of the session as it is then,
 * so a Grant never restores a key that `logout` or `--fresh` replaced
 * meanwhile, and two imports never drop each other's Grant. Throws
 * `grant_refused` for a Grant that fails a check.
 */
async function finishWithGrant(
  app: App,
  options: FinishWithGrantOptions
): Promise<LoginResult> {
  const { approved, text, group } = options
  const root = getAddress(approved.rootAddress)
  const signer = getAddress(approved.address)
  const scopes = savedScopes(approved)
  const grants = {
    root,
    ...(options.grants ??
      (await readScopes({ client: app.client, root, signer, scopes }))),
  }
  if (grants.granted.length === 0) {
    throw sessionExpired(app, scopes, await heldScopes(app, root, signer))
  }
  if (grants.missing.length > 0) {
    // Save the approval on the session as it is now, then permission_denied.
    const latest = updateSession(app, approved.address, (session) =>
      withApproval(session, grants)
    )
    return loginResult(app, latest, grants)
  }
  const opened = await openPastedGrant({ app, session: approved, text, group })
  let answered = true
  const session = updateSession(app, approved.address, (latest) => {
    const merged = withGrant(latest, opened, app.network, group)
    answered = merged.answered || latest.grantRequest == null
    return withApproval(merged.session, grants)
  })
  if (options.url !== undefined && !answered) {
    const held = groupOf(opened.grant.node)
    const asked = groupOf(session.grantRequest?.node ?? '')
    throw loginPending(app.network, options.url, {
      grant: true,
      approved: true,
      message: `Saved the pasted Grant for ${held == null ? 'the group key' : `group ${held}`}, but this login asked for ${asked == null ? 'the group key' : `group ${asked}`} and still waits for that Grant.`,
    })
  }
  return loginResult(app, session, grants)
}

/** Options for {@link awaitGrant}. */
type AwaitGrantOptions = {
  app: App
  session: ApprovedSession
  /** The console link that issues the Grant. */
  url: string
  /** Prompt for the Grant; otherwise return the link as `login_pending`. */
  prompt: boolean
  signal: AbortSignal
}

/**
 * Get the Grant an approved session asked for: a human pastes it at a
 * prompt; anyone else gets the console link as `login_pending`, whose steps
 * end with `filecoin login --grant`. A prompt closed without an answer, as
 * by Ctrl+D or the end of stdin, also gives `login_pending`, so the user can
 * finish with `--grant` later.
 */
async function awaitGrant(options: AwaitGrantOptions): Promise<LoginResult> {
  const { app, session, url } = options
  const pending = () =>
    loginPending(app.network, url, { grant: true, approved: true })
  if (!options.prompt) throw pending()
  const text = await prompts.grant(options.signal)
  if (text === undefined || text.trim() === '') throw pending()
  return finishWithGrant(app, {
    approved: session,
    text,
    group: askedGroup(session, text),
    url,
  })
}

/**
 * Error returned by `--grant` when no session key is saved: a Grant opens
 * only with the key it was made for, so the agent starts a login that asks
 * for one.
 */
function noKeyForGrant(network: Network): CliError {
  return new CliError({
    code: ErrorCodes.authRequired,
    message:
      'No session key for this network; a Grant opens only with the session key it was made for.',
    next: [
      {
        by: 'agent',
        command: encryptCommand(network),
        description:
          'Start a login that asks for a Grant, then relay the approval link it returns to the user',
      },
    ],
  })
}

/**
 * Error returned when `--scopes` asks for more than a saved key that is
 * pending or still valid. Replacing it would discard an approval the owner
 * may have signed, so that takes `--fresh`, and the user decides.
 */
function sessionConflict(
  app: App,
  session: StoredSession,
  requested: readonly ScopeId[],
  node: string | undefined
): CliError {
  const scopes = savedScopes(session)
  const state = session.rootAddress ? 'approved' : 'pending'
  const url = state === 'pending' ? authorizeUrl(app, session) : undefined
  return new CliError({
    code: ErrorCodes.sessionConflict,
    message: `A ${state} session key for ${scopes.join(', ')} is saved for ${app.network}. Replacing it takes --fresh.`,
    details: {
      address: session.address,
      state,
      scopes,
      ...(url ? { url } : {}),
    },
    next: [
      ...(url
        ? [
            {
              by: 'user' as const,
              description: `Open ${url} and approve the saved key with your wallet`,
            },
          ]
        : []),
      {
        by: 'agent',
        command: loginCommand({ network: app.network, check: true }),
        description: 'Keep the saved key and its scopes',
      },
      ...afterUserAgrees(
        `Decide whether to replace the saved ${state} key with a new one the wallet owner approves`,
        loginCommand({
          network: app.network,
          fresh: true,
          scopes: requested,
          node,
        })
      ),
    ],
  })
}

/**
 * Error returned by `--check` when the saved key has expired for every scope
 * it requested. `filecoin login` then replaces it, so the user decides first
 * when the key still holds a scope it didn't request.
 */
function sessionExpired(
  app: App,
  scopes: readonly ScopeId[],
  held: readonly ScopeId[]
): CliError {
  return new CliError({
    code: ErrorCodes.sessionExpired,
    message: `The saved session key expired for: ${scopes.join(', ')}.`,
    details: { missing: scopes },
    next: replaceSteps(
      held,
      loginCommand({ network: app.network }),
      'Authorize a new session key with the same scopes'
    ),
  })
}

/**
 * Authorize a session key through the Filecoin Pay console.
 *
 * The key is generated and saved locally before anything is opened, so an
 * interrupted login resumes with the same key. Only its address leaves this
 * machine: the owner reviews a prefilled console page and signs the approval
 * with their wallet. The CLI finds the approval on chain, so nothing is
 * copied back. Agents and pipes never wait or open a browser: they get the
 * approval link as a `login_pending` error and run `filecoin login --check` to
 * confirm.
 *
 * Flags left out keep the saved key's scopes, name, and expiry, so running
 * `filecoin login` again never changes the request. A new key replaces the saved
 * one only with `--fresh`, or when the saved key has expired.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/app/console/(console)/session-keys/page.tsx
 */
export default defineHandler(login, async (ctx) => {
  const { input } = ctx
  if (input.sessionKey) {
    throw invalidInput(
      'FILECOIN_SESSION_KEY is set; unset it to log in with the Filecoin Pay console.',
      'sessionKey'
    )
  }
  if (input.check) {
    for (const field of [
      'scopes',
      'name',
      'days',
      'fresh',
      'encrypt',
      'group',
      'grant',
    ] as const) {
      if (input[field] !== undefined && input[field] !== false) {
        throw invalidInput(
          `--check confirms the saved key as it is; drop --${field}.`,
          field
        )
      }
    }
  }
  if (input.grant !== undefined) {
    for (const field of [
      'scopes',
      'name',
      'days',
      'fresh',
      'encrypt',
      'group',
    ] as const) {
      if (input[field] !== undefined && input[field] !== false) {
        throw invalidInput(
          `--grant imports the Grant as the console issued it for the saved key; drop --${field}.`,
          field
        )
      }
    }
  }
  const group = input.group == null ? undefined : checkGroupInput(input.group)
  const app = await appFor(ctx)
  const human = ctx.mode.interactive && ctx.mode.agent === false
  const wait = input.wait ?? human
  const key = `sessions.${app.network}` as const
  const saved = app.config.get(key)
  const scopes = input.scopes ?? (saved ? savedScopes(saved) : DEFAULT_SCOPES)

  if (input.grant !== undefined) {
    if (!saved) throw noKeyForGrant(app.network)
    const asked = askedGroup(saved, input.grant)
    // Refuse a Grant for another key, or an expired one, before any wait.
    await precheck(input.grant, saved.privateKey as Hex, app.network, asked)
    if (saved.rootAddress) {
      return ctx.ok(
        await finishWithGrant(app, {
          approved: { ...saved, rootAddress: saved.rootAddress },
          text: input.grant,
          group: asked,
        })
      )
    }
    const check = {
      client: app.client,
      signer: getAddress(saved.address),
      scopes: savedScopes(saved),
      fromBlock: BigInt(saved.fromBlock),
    }
    const state = wait
      ? await waitForAuthorization({
          ...check,
          timeoutMs: input.timeout * 1000,
          signal: ctx.signal,
        })
      : await checkAuthorization(check)
    if (state.status === 'pending') {
      throw loginPending(app.network, authorizeUrl(app, saved), {
        grant: true,
      })
    }
    // The approval is saved once, with the Grant or with the error.
    return ctx.ok(
      await finishWithGrant(app, {
        approved: { ...saved, rootAddress: state.root },
        text: input.grant,
        grants: state,
        group: asked,
      })
    )
  }

  // The Grant this login asks for: the one --encrypt or --group names, else
  // one the saved login still waits for. --check only confirms the key.
  const encrypt = input.encrypt || group !== undefined
  const wanted = encrypt
    ? nodeOf(group)
    : input.check
      ? undefined
      : saved?.grantRequest?.node
  if (encrypt && !scopes.includes('addPieces')) {
    throw invalidInput(
      '--encrypt needs addPieces in --scopes: the console issues a Grant only to a key that can add pieces.',
      'scopes'
    )
  }
  let session: StoredSession | undefined

  if (saved && !input.fresh) {
    let current = saved
    const covered =
      input.scopes == null ||
      input.scopes.every((scope) => savedScopes(saved).includes(scope))

    // Resume a pending login that covers the request. Before replacing one
    // that doesn't, check whether the owner approved it in the meantime.
    if (!current.rootAddress) {
      if (covered) {
        session = current
      } else {
        const state = await checkAuthorization({
          client: app.client,
          signer: getAddress(current.address),
          scopes: savedScopes(current),
          fromBlock: BigInt(current.fromBlock),
        })
        if (state.status === 'pending') {
          throw sessionConflict(app, current, scopes, wanted)
        }
        current = saveApproval(app, current, state)
      }
    }

    // Reuse an approved key that has the requested scopes. A key the owner
    // approved with fewer scopes is permission_denied. Only an expired key,
    // with every scope gone, is replaced without --fresh.
    if (current.rootAddress) {
      const root = getAddress(current.rootAddress)
      const signer = getAddress(current.address)
      const grants = await readScopes({
        client: app.client,
        root,
        signer,
        scopes,
      })
      // An approved key asks the console for a Grant it lacks, without
      // --fresh: the Grant is for the same key. The link carries the key's
      // saved scopes, and the console issues a Grant only once all of them
      // are live, so they are what this checks.
      const keyScopes = savedScopes(current)
      const keyGrants =
        wanted !== undefined &&
        covered &&
        keyScopes.includes('addPieces') &&
        !holdsGrant(current, wanted)
          ? input.scopes == null
            ? grants
            : await readScopes({
                client: app.client,
                root,
                signer,
                scopes: keyScopes,
              })
          : undefined
      // --encrypt with --scopes the key's request doesn't cover needs a new
      // key; while this one holds a scope, the user decides.
      if (encrypt && !covered && !holdsGrant(current, nodeOf(group))) {
        const held = await heldScopes(app, root, signer)
        if (held.length > 0) throw sessionConflict(app, current, scopes, wanted)
      }
      // --encrypt on a key approved with fewer scopes is permission_denied;
      // a request kept from an earlier login is dropped.
      if (
        encrypt &&
        keyGrants !== undefined &&
        keyGrants.missing.length > 0 &&
        keyGrants.granted.length > 0
      ) {
        return ctx.ok(await finishLogin(app, current, { root, ...keyGrants }))
      }
      if (wanted !== undefined && keyGrants?.missing.length === 0) {
        const asking: ApprovedSession = {
          ...current,
          rootAddress: current.rootAddress,
          grantRequest:
            current.grantRequest?.node === wanted
              ? current.grantRequest
              : await requestGrant(current.privateKey as Hex, groupOf(wanted)),
        }
        saveSession(app.config, app.network, asking)
        const url = authorizeUrl(app, asking)
        if (wait && human) {
          ctx.log(`Issue the Grant in your browser:\n  ${url}`)
          if (input.open) openBrowser(url)
        }
        return ctx.ok(
          await awaitGrant({
            app,
            session: asking,
            url,
            prompt: wait && human,
            signal: ctx.signal,
          })
        )
      }
      if (
        grants.missing.length === 0 ||
        (input.scopes == null && grants.granted.length > 0)
      ) {
        return ctx.ok(await finishLogin(app, current, { root, ...grants }))
      }
      if (input.scopes != null) {
        const held = await readScopes({
          client: app.client,
          root,
          signer,
          scopes: savedScopes(current),
        })
        if (held.granted.length > 0) {
          throw sessionConflict(app, current, scopes, wanted)
        }
      }
      if (input.check) {
        throw sessionExpired(app, scopes, await heldScopes(app, root, signer))
      }
    }
  }

  // A new key keeps asking for the Grant the saved key asked for, or for the
  // widest one it held.
  const inherited = saved?.grantRequest?.node ?? widestNode(saved?.grants)
  if (!session) {
    if (input.check) throw notLoggedIn(app.network)
    const privateKey = generatePrivateKey()
    const fromBlock = await getBlockNumber(app.client, { cacheTime: 0 })
    session = {
      privateKey,
      address: privateKeyToAccount(privateKey).address,
      scopes,
      ...(saved?.name ? { name: saved.name } : {}),
      ...(saved?.days == null ? {} : { days: saved.days }),
      fromBlock: fromBlock.toString(),
      createdAt: new Date().toISOString(),
    }
  }
  let node =
    wanted ?? (session === saved || input.check ? undefined : inherited)

  // Flags given now change the name and expiry; the rest stay as saved.
  const pending: StoredSession = {
    ...session,
    name: input.name ?? session.name ?? DEFAULT_KEY_NAME,
    ...(input.days == null ? {} : { days: input.days }),
  }
  // The console issues a Grant only to a key that can add pieces. --encrypt
  // checked that above; a request kept from the saved key is dropped.
  if (!savedScopes(pending).includes('addPieces')) {
    node = undefined
    delete pending.grantRequest
  }
  if (node !== undefined && pending.grantRequest?.node !== node) {
    pending.grantRequest = await requestGrant(
      pending.privateKey as Hex,
      groupOf(node)
    )
  }
  saveSession(app.config, app.network, pending)
  const url = authorizeUrl(app, pending)
  const asksGrant = pending.grantRequest !== undefined
  // --check only confirms the key: the saved request waits for a later login.
  const promptsGrant = asksGrant && !input.check
  const check = {
    client: app.client,
    signer: getAddress(pending.address),
    scopes: savedScopes(pending),
    fromBlock: BigInt(pending.fromBlock),
  }

  /** Finish once the owner approved: get the Grant first if one was asked for. */
  const approvedWith = (
    state: Exclude<
      Awaited<ReturnType<typeof checkAuthorization>>,
      {
        status: 'pending'
      }
    >
  ): Promise<LoginResult> => {
    // A partial approval is permission_denied before any Grant: the console
    // issues one only once every requested scope is live.
    if (
      !promptsGrant ||
      state.missing.length > 0 ||
      holdsGrant(pending, pending.grantRequest?.node ?? '')
    ) {
      return finishLogin(app, pending, state)
    }
    const approved = saveApproval(app, pending, state)
    return awaitGrant({
      app,
      session: approved,
      url,
      prompt: wait && human,
      signal: ctx.signal,
    })
  }

  if (!wait) {
    const state = await checkAuthorization(check)
    if (state.status === 'pending') {
      throw loginPending(app.network, url, { grant: asksGrant })
    }
    return ctx.ok(await approvedWith(state))
  }

  ctx.log(
    asksGrant
      ? `Approve the session key and issue the Grant in your browser:\n  ${url}`
      : `Approve the session key in your browser:\n  ${url}`
  )
  if (input.open && human) openBrowser(url)
  ctx.progress({ phase: 'login', message: 'Waiting for approval on chain' })
  const state = await waitForAuthorization({
    ...check,
    timeoutMs: input.timeout * 1000,
    signal: ctx.signal,
  })
  if (state.status === 'pending') {
    throw loginPending(app.network, url, { grant: asksGrant })
  }
  return ctx.ok(await approvedWith(state))
})
