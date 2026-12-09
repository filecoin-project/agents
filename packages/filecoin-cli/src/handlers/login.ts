import { CliError, defineHandler } from 'clipact'
import { type Address, getAddress, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getBlockNumber } from 'viem/actions'
import type { App } from '../app.ts'
import {
  checkGroupInput,
  grantRequestCommand,
  groupOf,
  holdsGrant,
  nodeOf,
  requestGrant,
  widestNode,
} from '../auth/grants.ts'
import {
  checkAuthorization,
  classifyScopes,
  readExpirations,
  readScopes,
  type ScopeGrants,
  waitForAuthorization,
} from '../auth/login.ts'
import { openBrowser } from '../auth/open-browser.ts'
import { DEFAULT_KEY_NAME, SCOPE_IDS } from '../auth/scope-ids.ts'
import { DEFAULT_SCOPES, type ScopeId } from '../auth/scopes.ts'
import {
  afterUserAgrees,
  authorizeUrl,
  loginCommand,
  loginPending,
  notLoggedIn,
  replaceSteps,
  savedScopes,
} from '../auth/session.ts'
import {
  type ApprovedSession,
  awaitGrant,
  type EncryptionResult,
  encryptionOf,
  saveApproval,
  sessionExpired,
  updateSession,
} from '../auth/session-flow.ts'
import { login } from '../commands/login.ts'
import { type StoredSession, saveSession } from '../config.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import { appFor } from './context.ts'

/** Result of a completed login. */
type LoginResult = {
  network: string
  address: string
  rootAddress: string
  scopes: ScopeId[]
  expiresAt?: string
  encryption?: EncryptionResult
}

/** Options for {@link loginResult}. */
type ResultOptions = {
  /** The Grant node the login asked for, kept in a `--fresh` step. */
  node?: string | undefined
  /** Every scope the key holds, when already read. */
  held?: readonly ScopeId[] | undefined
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
      (
        await readScopes({
          client: app.client,
          root: grants.root,
          signer: getAddress(session.address),
          scopes: SCOPE_IDS,
        })
      ).granted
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
 * Confirm the saved session key as it is (`filecoin login --check`), without
 * generating a new key, changing its request, or prompting for a Grant.
 */
async function handleCheck(
  app: App,
  saved: StoredSession | undefined
): Promise<LoginResult> {
  if (!saved) throw notLoggedIn(app.network)
  const keyScopes = savedScopes(saved)
  if (saved.rootAddress) {
    const root = getAddress(saved.rootAddress)
    const expirations = await readExpirations({
      client: app.client,
      root,
      signer: getAddress(saved.address),
    })
    const grants = { root, ...classifyScopes(keyScopes, expirations) }
    const held = classifyScopes(SCOPE_IDS, expirations).granted
    if (grants.granted.length === 0) {
      throw sessionExpired(app, keyScopes, held)
    }
    return finishLogin(app, saved, grants, { held })
  }
  const state = await checkAuthorization({
    client: app.client,
    signer: getAddress(saved.address),
    scopes: keyScopes,
    fromBlock: BigInt(saved.fromBlock),
  })
  if (state.status === 'pending') {
    throw loginPending(app.network, authorizeUrl(app, saved), {
      grant: saved.grantRequest != null,
    })
  }
  return finishLogin(app, saved, state)
}

/** What a login asks of an already-approved key, for {@link reuseApproved}. */
type LoginRequest = {
  /** The scopes asked for: `--scopes`, else the saved ones. */
  scopes: readonly ScopeId[]
  /** Whether `--scopes` was given. */
  explicitScopes: boolean
  /** Whether the saved key's request covers `--scopes`. */
  covered: boolean
  /** The Grant node explicitly asked for by `--encrypt` or `--group`. */
  wanted: string | undefined
  /** Whether an interactive human should be prompted to paste a pending Grant. */
  promptGrant: boolean
  /** Whether to open the console URL in a browser when prompting a human. */
  open: boolean
  /** Log a line before prompting a human. */
  log: (message: string) => void
  signal: AbortSignal
}

/**
 * Reuse an approved key that has the requested scopes, reading every scope
 * it holds in one call. A key the owner approved with fewer scopes is
 * `permission_denied`, and `--scopes` the key's request doesn't cover is
 * `session_conflict` while it holds a scope. When `--encrypt` or `--group`
 * asks for a Grant the approved key doesn't hold yet, prompts a human (or
 * returns `grant_pending` for agents) if the same `grantRequest` is already
 * pending, and otherwise returns `session_conflict` pointing to
 * `filecoin grants request`. Plain `filecoin login` ignores any saved
 * `grantRequest`. Returns undefined when the key has expired, with every
 * scope gone, so the login replaces it.
 */
async function reuseApproved(
  app: App,
  current: ApprovedSession,
  request: LoginRequest
): Promise<LoginResult | undefined> {
  const { scopes, wanted, covered } = request
  const root = getAddress(current.rootAddress)
  const expirations = await readExpirations({
    client: app.client,
    root,
    signer: getAddress(current.address),
  })
  const grants = { root, ...classifyScopes(scopes, expirations) }
  const held = classifyScopes(SCOPE_IDS, expirations).granted
  const keyScopes = savedScopes(current)
  const keyGrants = { root, ...classifyScopes(keyScopes, expirations) }

  if (wanted !== undefined && !holdsGrant(current, wanted)) {
    if (!covered) {
      if (held.length > 0) throw sessionConflict(app, current, scopes, wanted)
    } else if (keyGrants.missing.length > 0) {
      if (keyGrants.granted.length > 0) {
        return finishLogin(app, current, keyGrants, { node: wanted, held })
      }
    } else if (current.grantRequest?.node === wanted) {
      const url = authorizeUrl(app, current)
      if (request.promptGrant) {
        request.log(`Issue the Grant in your browser:\n  ${url}`)
        if (request.open) openBrowser(url)
      }
      const updated = await awaitGrant({
        app,
        session: current,
        url,
        asked: wanted,
        prompt: request.promptGrant,
        signal: request.signal,
      })
      return loginResult(app, updated, keyGrants, { node: wanted, held })
    } else {
      throw new CliError({
        code: ErrorCodes.sessionConflict,
        message: `A session key is already approved for ${app.network}. Use filecoin grants request to request a Grant for it.`,
        details: {
          address: current.address,
          state: 'approved',
          scopes: keyScopes,
        },
        next: [
          {
            by: 'agent',
            command: grantRequestCommand(app.network, groupOf(wanted)),
            description: 'Request a group key Grant for the saved session key',
          },
        ],
      })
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
  return undefined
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
 * With `--encrypt` or `--group`, a new or pending login also asks the console
 * for a group key Grant in the same visit. Flags left out keep the saved key's
 * scopes, name, and expiry, so running `filecoin login` again never changes the
 * request. A new key replaces the saved one only with `--fresh`, or when the
 * saved key has expired.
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
  const saved = app.config.get(`sessions.${app.network}`)
  if (input.check) return ctx.ok(await handleCheck(app, saved))

  const human = ctx.mode.interactive && ctx.mode.agent === false
  const wait = input.wait ?? human
  const scopes = input.scopes ?? (saved ? savedScopes(saved) : DEFAULT_SCOPES)
  const encrypt = input.encrypt || group !== undefined
  const explicitNode = encrypt ? nodeOf(group) : undefined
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
          throw sessionConflict(
            app,
            current,
            scopes,
            explicitNode ?? saved.grantRequest?.node
          )
        }
        current = saveApproval(app, current.address, state)
      }
    }

    if (current.rootAddress) {
      const result = await reuseApproved(
        app,
        { ...current, rootAddress: current.rootAddress },
        {
          scopes,
          explicitScopes: input.scopes != null,
          covered,
          wanted: explicitNode,
          promptGrant: wait && human,
          open: input.open && human,
          log: (message) => ctx.log(message),
          signal: ctx.signal,
        }
      )
      if (result) return ctx.ok(result)
    }
  }

  // A new key keeps asking for the Grant the saved key asked for, or for the
  // widest one it held. A resumed pending login keeps its saved request.
  const inherited = saved?.grantRequest?.node ?? widestNode(saved?.grants)
  if (!session) {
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
  let node = explicitNode ?? (resumed ? saved.grantRequest?.node : inherited)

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
  // Non-interactive bare `filecoin login` matches reuseApproved by confirming
  // the key without failing on a saved grantRequest unless --encrypt/--group
  // was passed; interactive humans resuming a pending --encrypt login still
  // get the paste prompt.
  const promptsGrant =
    asksGrant && ((wait && human) || explicitNode !== undefined)
  const check = {
    client: app.client,
    signer: getAddress(pending.address),
    scopes: savedScopes(pending),
    fromBlock: BigInt(pending.fromBlock),
  }

  /** Finish once the owner approved: get the Grant first if one was asked for. */
  const approvedWith = async (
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
    // Check the session as saved now: another process may have imported the
    // Grant during the wait. The prompt answers the request `url` showed.
    const approved = saveApproval(app, pending.address, state)
    if (holdsGrant(approved, asked)) return loginResult(app, approved, state)
    const updated = await awaitGrant({
      app,
      session: approved,
      url,
      asked,
      prompt: wait && human,
      signal: ctx.signal,
    })
    return loginResult(app, updated, state, { node: asked })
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
 * Refuse flags that `--check` can't honor: `--check` confirms the saved key
 * as it is.
 */
function refuseConflictingFlags(input: {
  check: boolean
  scopes?: readonly ScopeId[] | undefined
  name?: string | undefined
  days?: number | undefined
  fresh: boolean
  encrypt: boolean
  group?: string | undefined
}): void {
  if (!input.check) return
  const flags = ['scopes', 'name', 'days', 'fresh', 'encrypt', 'group'] as const
  for (const field of flags) {
    if (input[field] !== undefined && input[field] !== false) {
      throw invalidInput(
        `--check confirms the saved key as it is; drop --${field}.`,
        field
      )
    }
  }
}
