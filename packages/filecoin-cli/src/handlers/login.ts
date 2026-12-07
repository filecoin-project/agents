import { CliError, defineHandler, type Next } from 'clipact'
import { type Address, getAddress, type Hex, isAddressEqual } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getBlockNumber } from 'viem/actions'
import type { App } from '../app.ts'
import {
  checkGroupInput,
  covers,
  encryptCommand,
  groupOf,
  holdsGrant,
  nodeOf,
  openPastedGrant,
  precheck,
  type Retry,
  requestGrant,
  retryFor,
  widestNode,
  withGrant,
} from '../auth/grants.ts'
import {
  buildAuthorizeUrl,
  checkAuthorization,
  classifyScopes,
  readExpirations,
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

/**
 * Change the saved session of key `address` in one locked read and write of
 * `config.json`, so no other `filecoin` process writes between them, and
 * return it. Every write to a key that is already saved goes through here
 * and changes only its own fields, so it never undoes a Grant that another
 * login imported meanwhile. Also drops the record of the key `logout` last
 * forgot, as `saveSession` does. Throws `auth_required` or
 * `session_conflict`, saving nothing, when the saved key is no longer
 * `address`, or when `root` is given and the saved key is approved by
 * another wallet.
 */
function updateSession(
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
function saveApproval(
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
 * The Grant node a `--fresh` step asks for: `node` when the scopes include
 * `addPieces`, since `--encrypt` refuses scopes without it.
 */
function freshNode(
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

/** Options for {@link loginResult}. */
type ResultOptions = {
  /** The Grant node the login asked for, kept in a `--fresh` step. */
  node?: string | undefined
  /** Every scope the key holds, when already read. */
  held?: readonly ScopeId[] | undefined
}

/**
 * Save an approved session. Returns the result when every requested scope
 * was granted; throws `permission_denied` with the missing scopes when some
 * were not.
 */
function finishLogin(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address },
  options: ResultOptions = {}
): Promise<LoginResult> {
  return loginResult(
    app,
    saveApproval(app, session.address, grants),
    grants,
    options
  )
}

/**
 * The result of an approved session that is already saved. Throws
 * `permission_denied` with the missing scopes when some were not granted;
 * its `--fresh` step asks again for the Grant the login asked for.
 */
async function loginResult(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address },
  options: ResultOptions = {}
): Promise<LoginResult> {
  if (grants.missing.length > 0) {
    const held =
      options.held ??
      (await heldScopes(app, grants.root, getAddress(session.address)))
    const node = freshNode(
      savedScopes(session),
      options.node ?? session.grantRequest?.node
    )
    throw new CliError({
      code: ErrorCodes.permissionDenied,
      message: `The wallet owner did not grant: ${grants.missing.join(', ')}.`,
      details: { missing: grants.missing },
      next: replaceSteps(
        held,
        loginCommand({ network: app.network, fresh: true, node }),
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
 * Error returned when the saved session changed while a login ran, such as
 * when another terminal ran `filecoin login --fresh`. A Grant opens only
 * with the key it was made for, so nothing is saved over the new key.
 */
function sessionChanged(
  app: App,
  current: StoredSession | undefined
): CliError {
  if (!current) return notLoggedIn(app.network)
  return new CliError({
    code: ErrorCodes.sessionConflict,
    message: `The saved session key for ${app.network} changed while this login ran, so this login saved nothing.`,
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
  /** The next steps of a refusal, `session_expired`, or `permission_denied`. */
  retry: Retry
  /**
   * The prompt's console link and the Grant node it asked for. A pasted
   * Grant answers that request, so a Grant that doesn't is saved, and the
   * login stays `login_pending` with this link. `FILECOIN_GRANT` imports any
   * group.
   */
  prompt?: { url: string; asked: string } | undefined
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
  const { approved, text, retry, prompt } = options
  const root = getAddress(approved.rootAddress)
  const signer = getAddress(approved.address)
  const scopes = savedScopes(approved)
  const grants = {
    root,
    ...(options.grants ??
      (await readScopes({ client: app.client, root, signer, scopes }))),
  }
  if (grants.granted.length === 0) {
    // The key may still be pending on disk, where a bare login resumes it.
    throw sessionExpired(app, scopes, await heldScopes(app, root, signer), {
      fresh: true,
      node: freshNode(scopes, retry.node?.()),
    })
  }
  if (grants.missing.length > 0) {
    // Save the approval on the session as it is now, then permission_denied.
    const latest = saveApproval(app, approved.address, grants)
    return loginResult(app, latest, grants, { node: retry.node?.() })
  }
  const opened = await openPastedGrant({ app, session: approved, text, retry })
  const session = updateSession(
    app,
    approved.address,
    (latest) =>
      withApproval(withGrant(latest, opened, app.network, retry), grants),
    root
  )
  // The request the prompt showed, not one another login saved meanwhile.
  const asked = prompt?.asked
  if (
    prompt &&
    asked &&
    !holdsGrant(session, asked) &&
    !covers(asked, opened.grant.node)
  ) {
    const name = (n: string) => {
      const g = groupOf(n)
      return g == null ? 'the group key' : `group ${g}`
    }
    throw loginPending(app.network, prompt.url, {
      grant: true,
      approved: true,
      message: `Saved the pasted Grant for ${name(opened.grant.node)}, but this login asked for ${name(asked)} and still waits for that Grant.`,
    })
  }
  return loginResult(app, session, grants)
}

/** What a login flow takes from the handler's context. */
type Flow = {
  app: App
  /** Wait on chain for the owner's approval. */
  wait: boolean
  /** A human at a terminal, who can paste a Grant at a prompt. */
  human: boolean
  /** Open the console link in a browser. */
  open: boolean
  timeout: number
  signal: AbortSignal
  log: (message: string) => void
}

/** Options for {@link awaitGrant}. */
type AwaitGrantOptions = {
  app: App
  session: ApprovedSession
  /** The console link that issues the Grant. */
  url: string
  /** The Grant node `url` asks for. */
  asked: string
  /** Prompt for the Grant; otherwise return the link as `login_pending`. */
  prompt: boolean
  signal: AbortSignal
}

/**
 * Get the Grant an approved session asked for: a human pastes it at a
 * prompt; anyone else gets the console link as `login_pending`, whose steps
 * end with `filecoin login` reading `FILECOIN_GRANT`. A prompt closed without
 * an answer, as by Ctrl+D or the end of stdin, also gives `login_pending`, so
 * the user can finish with `FILECOIN_GRANT` later.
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
    retry: { node: () => options.asked, scopes: session.scopes },
    prompt: { url, asked: options.asked },
  })
}

/**
 * Ask the console for a Grant of `node` for an approved key, without
 * `--fresh`: the Grant is for the same key. Saves the request with the key,
 * then prompts a human or returns the link as `login_pending`. When another
 * login imported a Grant that covers `node` meanwhile, saves nothing and
 * returns the result.
 */
async function askForGrant(
  flow: Flow,
  current: ApprovedSession,
  node: string,
  grants: ScopeGrants & { root: Address }
): Promise<LoginResult> {
  const { app } = flow
  const grantRequest =
    current.grantRequest?.node === node
      ? current.grantRequest
      : await requestGrant(current.privateKey as Hex, groupOf(node))
  let held = false
  const latest = updateSession(
    app,
    current.address,
    (latest) => {
      held = holdsGrant(latest, node)
      return held ? latest : { ...latest, grantRequest }
    },
    grants.root
  )
  if (held) return loginResult(app, latest, grants)
  const asking = { ...latest, rootAddress: current.rootAddress }
  const url = authorizeUrl(app, asking)
  const prompt = flow.wait && flow.human
  if (prompt) {
    flow.log(`Issue the Grant in your browser:\n  ${url}`)
    if (flow.open) openBrowser(url)
  }
  return awaitGrant({
    app,
    session: asking,
    url,
    asked: node,
    prompt,
    signal: flow.signal,
  })
}

/**
 * `FILECOIN_GRANT` on `filecoin login`: check a Grant against the saved key,
 * confirm the key's approval as `--check` does, waiting only for a human, and
 * import the Grant.
 */
async function importGrant(
  flow: Flow,
  saved: StoredSession,
  text: string
): Promise<LoginResult> {
  const { app } = flow
  const retry = retryFor(saved, text)
  // Refuse a Grant for another key, or an expired one, before any wait.
  await precheck(text, saved.privateKey as Hex, app.network, retry)
  if (saved.rootAddress) {
    return finishWithGrant(app, {
      approved: { ...saved, rootAddress: saved.rootAddress },
      text,
      retry,
    })
  }
  const check = {
    client: app.client,
    signer: getAddress(saved.address),
    scopes: savedScopes(saved),
    fromBlock: BigInt(saved.fromBlock),
  }
  const state = flow.wait
    ? await waitForAuthorization({
        ...check,
        timeoutMs: flow.timeout * 1000,
        signal: flow.signal,
      })
    : await checkAuthorization(check)
  if (state.status === 'pending') {
    // A link without Grant parameters issues no Grant: once the owner
    // approves, running login with the same FILECOIN_GRANT finishes it.
    throw loginPending(
      app.network,
      authorizeUrl(app, saved),
      saved.grantRequest ? { grant: true } : { regrant: true }
    )
  }
  // The approval is saved once, with the Grant or with the error.
  return finishWithGrant(app, {
    approved: { ...saved, rootAddress: state.root },
    text,
    grants: state,
    retry,
  })
}

/** What a login asks of a saved key, for {@link reuseApproved}. */
type LoginRequest = {
  /** The scopes asked for: `--scopes`, else the saved ones. */
  scopes: readonly ScopeId[]
  /** Whether `--scopes` was given. */
  explicitScopes: boolean
  /** Whether the saved key's request covers `--scopes`. */
  covered: boolean
  /** The Grant node asked for, by `--encrypt`, `--group`, or a saved request. */
  wanted: string | undefined
  /** Whether `--encrypt` or `--group` was given. */
  encrypt: boolean
  check: boolean
}

/**
 * Reuse an approved key that has the requested scopes, reading every scope
 * it holds in one call. A key the owner approved with fewer scopes is
 * `permission_denied`, and `--scopes` the key's request doesn't cover is
 * `session_conflict` while it holds a scope. An approved key asks the console
 * for a Grant it lacks. Returns undefined when the key has expired, with
 * every scope gone, so the login replaces it.
 */
async function reuseApproved(
  flow: Flow,
  current: ApprovedSession,
  request: LoginRequest
): Promise<LoginResult | undefined> {
  const { app } = flow
  const { scopes, wanted, encrypt, covered } = request
  const root = getAddress(current.rootAddress)
  const signer = getAddress(current.address)
  const expirations = await readExpirations({
    client: app.client,
    root,
    signer,
  })
  const read = (list: readonly ScopeId[]) => ({
    root,
    ...classifyScopes(list, expirations),
  })
  const grants = read(scopes)
  const held = read(SCOPE_IDS).granted
  // The console link carries the key's saved scopes and issues a Grant only
  // once all of them are live, so a Grant request checks those.
  const keyScopes = savedScopes(current)
  const keyGrants = read(keyScopes)
  if (wanted !== undefined && !holdsGrant(current, wanted)) {
    if (encrypt && !covered) {
      // The key's request can't carry --scopes: that takes a new key.
      if (held.length > 0) throw sessionConflict(app, current, scopes, wanted)
    } else if (covered && keyScopes.includes('addPieces')) {
      if (keyGrants.missing.length === 0) {
        return askForGrant(flow, current, wanted, keyGrants)
      }
      // --encrypt on a key approved with fewer scopes is permission_denied;
      // a request kept from an earlier login is left out.
      if (encrypt && keyGrants.granted.length > 0) {
        return finishLogin(app, current, keyGrants, { node: wanted, held })
      }
    }
  }
  if (
    grants.missing.length === 0 ||
    (!request.explicitScopes && grants.granted.length > 0)
  ) {
    return finishLogin(app, current, grants, { node: wanted, held })
  }
  if (request.explicitScopes && keyGrants.granted.length > 0) {
    throw sessionConflict(app, current, scopes, freshNode(scopes, wanted))
  }
  if (request.check) throw sessionExpired(app, scopes, held)
  return undefined
}

/**
 * Error returned when `FILECOIN_GRANT` is set and no session key is saved: a
 * Grant opens only with the key it was made for, so the agent starts a login
 * that asks for one.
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
 * may have signed, so that takes `--fresh`, and the user decides. The
 * `--fresh` step keeps the Grant node the login asked for.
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
          node: freshNode(requested, node),
        })
      ),
    ],
  })
}

/** Options for {@link sessionExpired}. */
type SessionExpiredOptions = {
  /** Step to `--fresh`, for a key that may still be pending on disk. */
  fresh?: boolean
  /** The Grant node the new key asks for. */
  node?: string | undefined
}

/**
 * Error returned when the saved key has expired for every scope it
 * requested. `filecoin login` then replaces it, so the user decides first
 * when the key still holds a scope it didn't request.
 */
function sessionExpired(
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
        node: options.node,
      }),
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
  refuseConflictingFlags(input)
  const group = input.group == null ? undefined : checkGroupInput(input.group)
  const app = await appFor(ctx)
  const human = ctx.mode.interactive && ctx.mode.agent === false
  const wait = input.wait ?? human
  const flow: Flow = {
    app,
    wait,
    human,
    open: input.open,
    timeout: input.timeout,
    signal: ctx.signal,
    log: (message) => ctx.log(message),
  }
  const saved = app.config.get(`sessions.${app.network}`)
  const scopes = input.scopes ?? (saved ? savedScopes(saved) : DEFAULT_SCOPES)

  if (input.grant !== undefined) {
    if (!saved) throw noKeyForGrant(app.network)
    return ctx.ok(await importGrant(flow, saved, input.grant))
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
        current = saveApproval(app, current.address, state)
      }
    }

    if (current.rootAddress) {
      const result = await reuseApproved(
        flow,
        { ...current, rootAddress: current.rootAddress },
        {
          scopes,
          explicitScopes: input.scopes != null,
          covered,
          wanted,
          encrypt,
          check: input.check,
        }
      )
      if (result) return ctx.ok(result)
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
  const resumed = session === saved
  let node = wanted ?? (resumed || input.check ? undefined : inherited)

  // Flags given now change the name and expiry; the rest stay as saved.
  let pending: StoredSession = {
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
  if (resumed) {
    // Change only the fields this login sets on the saved key: the flags
    // given, and a request this run made or dropped.
    const request = pending.grantRequest
    const setsRequest = request !== session.grantRequest
    pending = updateSession(app, pending.address, (latest) => {
      const { grantRequest, ...rest } = latest
      const kept = setsRequest ? request : grantRequest
      return {
        ...rest,
        name: input.name ?? latest.name ?? DEFAULT_KEY_NAME,
        ...(input.days == null ? {} : { days: input.days }),
        ...(kept ? { grantRequest: kept } : {}),
      }
    })
  } else {
    saveSession(app.config, app.network, pending)
  }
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
    const asked = pending.grantRequest?.node
    if (!promptsGrant || asked === undefined || state.missing.length > 0) {
      return finishLogin(app, pending, state)
    }
    // Check the session as saved now: another login may have imported the
    // Grant during the wait. The prompt answers the request `url` showed.
    const approved = saveApproval(app, pending.address, state)
    if (holdsGrant(approved, asked)) return loginResult(app, approved, state)
    return awaitGrant({
      app,
      session: approved,
      url,
      asked,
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
  if (promptsGrant && human) {
    // A progress event would stay on the status line, with its heartbeat,
    // under the paste prompt that follows. clipact can't end one, so a human
    // who will paste a Grant gets a plain line.
    ctx.log('Waiting for approval on chain…')
  } else {
    ctx.progress({ phase: 'login', message: 'Waiting for approval on chain' })
  }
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

/**
 * Refuse flags that `--check` or `FILECOIN_GRANT` can't honor: `--check`
 * confirms the saved key as it is, and `FILECOIN_GRANT` imports a Grant as the
 * console issued it for the saved key.
 */
function refuseConflictingFlags(input: {
  check: boolean
  grant?: string | undefined
  scopes?: readonly ScopeId[] | undefined
  name?: string | undefined
  days?: number | undefined
  fresh: boolean
  encrypt: boolean
  group?: string | undefined
}): void {
  const flags = ['scopes', 'name', 'days', 'fresh', 'encrypt', 'group'] as const
  const given = (field: (typeof flags)[number] | 'grant') =>
    input[field] !== undefined && input[field] !== false
  if (input.check) {
    for (const field of flags) {
      if (given(field)) {
        throw invalidInput(
          `--check confirms the saved key as it is; drop --${field}.`,
          field
        )
      }
    }
    if (given('grant')) {
      throw invalidInput(
        '--check confirms the saved key as it is; unset FILECOIN_GRANT.',
        'grant'
      )
    }
  }
  if (input.grant !== undefined) {
    for (const field of flags) {
      if (given(field)) {
        throw invalidInput(
          `FILECOIN_GRANT imports the Grant as the console issued it for the saved key; drop --${field}.`,
          field
        )
      }
    }
  }
}
