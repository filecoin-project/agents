import type { Expirations } from '@filoz/synapse-core/session-key'
import { CliError, defineHandler, type Next } from 'clipact'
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
  type ScopeGrants,
  waitForAuthorization,
} from '../auth/login.ts'
import { openBrowser } from '../auth/open-browser.ts'
import { DEFAULT_KEY_NAME, SCOPE_IDS } from '../auth/scope-ids.ts'
import { DEFAULT_SCOPES, type ScopeId } from '../auth/scopes.ts'
import {
  authorizeUrl,
  grantImportCommand,
  grantUrl,
  loginCommand,
  loginPending,
  notLoggedIn,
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
  /** Lowercase session key address. */
  sessionAddress: string
  /** Lowercase address of the wallet that authorized the key. */
  rootAddress: string
  scopes: ScopeId[]
  expiresAt?: string
  encryption?: EncryptionResult
}

/** Combine `existing` scopes with any additional `requested` scopes in order. */
function mergeScopes(
  existing: readonly ScopeId[],
  requested: readonly ScopeId[] | undefined
): ScopeId[] {
  if (!requested) return [...existing]
  return [
    ...existing,
    ...requested.filter((scope) => !existing.includes(scope)),
  ]
}

/** Whether two scope lists hold the same scopes in the same order. */
function sameScopes(a: readonly ScopeId[], b: readonly ScopeId[]): boolean {
  return a.length === b.length && a.every((scope, i) => scope === b[i])
}

/**
 * Error returned when the session key lacks one or more requested scopes.
 * Points back to the console link for the same key so the owner can finish
 * approving without replacing it; when some scopes are live, also offers a
 * step to drop the unapproved scopes.
 */
function permissionDenied(
  app: App,
  session: StoredSession,
  missing: readonly ScopeId[],
  keepLiveScopes?: readonly ScopeId[]
): CliError {
  const url = authorizeUrl(app, session)
  const wallet = session.rootAddress
    ? `wallet ${session.rootAddress}`
    : 'your wallet'
  const next: Next[] = [
    {
      by: 'user',
      description: session.grantRequest
        ? `Open ${url}, approve the missing scopes (${missing.join(', ')}) with ${wallet}, and copy the Grant (fgr1_…) the console shows`
        : `Open ${url} and approve the missing scopes (${missing.join(', ')}) with ${wallet}`,
    },
    {
      by: 'agent',
      command: loginCommand({ network: app.network, check: true }),
      description: 'Confirm the saved key after the user approves',
    },
  ]
  if (session.grantRequest) {
    next.push({
      by: 'agent',
      command: grantImportCommand(app.network),
      description: 'Import the Grant the user copied',
    })
  }
  if (keepLiveScopes?.length) {
    next.push({
      by: 'agent',
      command: loginCommand({ network: app.network, scopes: keepLiveScopes }),
      description:
        'Drop the unapproved scopes and keep the currently live scopes',
    })
  }
  return new CliError({
    code: ErrorCodes.permissionDenied,
    message: session.rootAddress
      ? `The session key is missing required scopes: ${missing.join(', ')}.`
      : `The wallet owner did not grant: ${missing.join(', ')}.`,
    details: { missing: [...missing] },
    next,
  })
}

/** Build a login result, or throw `permission_denied` when scopes are missing. */
function loginResult(
  app: App,
  session: StoredSession,
  grants: ScopeGrants & { root: Address },
  keepLiveScopes?: readonly ScopeId[]
): LoginResult {
  if (grants.missing.length > 0) {
    throw permissionDenied(app, session, grants.missing, keepLiveScopes)
  }
  const encryption = encryptionOf(session)
  return {
    network: app.network,
    sessionAddress: session.address.toLowerCase(),
    rootAddress: grants.root.toLowerCase(),
    scopes: grants.granted,
    ...(grants.expiresAt
      ? { expiresAt: new Date(Number(grants.expiresAt) * 1000).toISOString() }
      : {}),
    ...(encryption ? { encryption } : {}),
  }
}

/**
 * Confirm the saved session key as it is (`filecoin login --check`), without
 * generating a new key, changing its request, opening a browser, or waiting.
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
    const held = classifyScopes(SCOPE_IDS, expirations).granted
    const grants = { root, ...classifyScopes(keyScopes, expirations) }
    if (held.length === 0 || grants.granted.length === 0) {
      throw sessionExpired(app, keyScopes)
    }
    const updated = saveApproval(app, saved.address, grants)
    return loginResult(
      app,
      updated,
      grants,
      grants.missing.length > 0 ? grants.granted : undefined
    )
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
  const updated = saveApproval(app, saved.address, state)
  return loginResult(
    app,
    updated,
    state,
    state.missing.length > 0 && state.granted.length > 0
      ? state.granted
      : undefined
  )
}

/**
 * Authorize a session key through the Filecoin Pay console.
 *
 * The key is generated and saved locally before anything is opened, so an
 * interrupted login resumes with the same key. Flags left out keep the saved
 * key's scopes, name, and expiry. Passing additional `--scopes`, a different
 * `--name` or `--days`, or re-running when a scope is missing updates the same
 * key on `/console/setup` so existing Grants stay valid. A new key replaces
 * the saved one only when every scope on chain has expired; run `filecoin
 * logout` first to replace a live key.
 *
 * With `--encrypt` or `--group`, a new, pending, or re-authorized login also
 * asks the console for a group key Grant in the same visit.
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
  const promptGrant = wait && human
  const explicitNode =
    input.encrypt || group !== undefined ? nodeOf(group) : undefined

  /** Collect a Grant for an already-approved session (prompt or `grant_pending`). */
  const collectGrant = async (
    approved: ApprovedSession,
    asked: string,
    requireFresh: boolean,
    logLink: boolean
  ) => {
    const url = grantUrl(app, approved)
    if (logLink && promptGrant) {
      ctx.log(`Issue the Grant in your browser:\n  ${url}`)
      if (input.open) openBrowser(url)
    }
    return await awaitGrant({
      app,
      session: approved,
      url,
      asked,
      prompt: promptGrant,
      requireFresh,
      signal: ctx.signal,
    })
  }

  let session: StoredSession | undefined
  let reauthScopes: ScopeId[] | undefined
  let afterExpirations: Partial<Expirations> | undefined

  if (saved) {
    let current = saved
    let prefetched: Partial<Expirations> | undefined
    const addsScopes =
      mergeScopes(savedScopes(saved), input.scopes).length >
      savedScopes(saved).length
    const changesMeta =
      (input.name !== undefined &&
        input.name !== (saved.name ?? DEFAULT_KEY_NAME)) ||
      (input.days !== undefined && input.days !== (saved.days ?? 30))

    // Check a pending key once on chain so we never overwrite an approval or
    // scan logs twice.
    if (!current.rootAddress) {
      const state = await checkAuthorization({
        client: app.client,
        signer: getAddress(current.address),
        scopes: savedScopes(current),
        fromBlock: BigInt(current.fromBlock),
      })
      if (state.status === 'pending') {
        session = current
      } else {
        prefetched = state.expirations
        current = saveApproval(app, current.address, state)
        if (!(addsScopes || changesMeta)) {
          if (state.missing.length > 0) {
            return ctx.ok(loginResult(app, current, state))
          }
          const asked = current.grantRequest?.node
          if (
            asked !== undefined &&
            (promptGrant || explicitNode !== undefined) &&
            (explicitNode === undefined || explicitNode === asked) &&
            !holdsGrant(current, asked)
          ) {
            const updated = await collectGrant(
              current as ApprovedSession,
              asked,
              false,
              true
            )
            return ctx.ok(loginResult(app, updated, state))
          }
          if (explicitNode === undefined || holdsGrant(current, explicitNode)) {
            return ctx.ok(loginResult(app, current, state))
          }
        }
      }
    }

    if (current.rootAddress) {
      const approved = current as ApprovedSession
      const root = getAddress(approved.rootAddress)
      const expirations =
        prefetched ??
        (await readExpirations({
          client: app.client,
          root,
          signer: getAddress(approved.address),
        }))
      const read = (list: readonly ScopeId[]) => ({
        root,
        ...classifyScopes(list, expirations),
      })
      const activeScopes = savedScopes(approved)
      const keyGrants = read(activeScopes)

      if (read(SCOPE_IDS).granted.length > 0) {
        const targetScopes = input.scopes
          ? mergeScopes(
              read(input.scopes).missing.length > 0
                ? activeScopes
                : keyGrants.granted,
              input.scopes
            )
          : activeScopes
        const targetGrants = read(targetScopes)
        const nowSec = BigInt(Math.floor(Date.now() / 1000))
        const updateMeta =
          changesMeta ||
          (input.days !== undefined &&
            targetGrants.expiresAt !== undefined &&
            nowSec + BigInt(input.days) * 86_400n >
              targetGrants.expiresAt + 3600n)

        if (updateMeta || targetGrants.missing.length > 0) {
          session = approved
          reauthScopes = targetScopes
          afterExpirations = updateMeta ? expirations : undefined
        } else {
          const scopesChanged = !sameScopes(targetScopes, activeScopes)
          const updated = saveApproval(
            app,
            approved.address,
            targetGrants,
            scopesChanged ? targetScopes : undefined
          )
          if (explicitNode !== undefined) {
            if (updated.grantRequest?.node === explicitNode) {
              const withGrant = await collectGrant(
                updated,
                explicitNode,
                holdsGrant(updated, explicitNode),
                true
              )
              return ctx.ok(loginResult(app, withGrant, targetGrants))
            }
            if (!holdsGrant(updated, explicitNode)) {
              throw new CliError({
                code: ErrorCodes.sessionConflict,
                message: `A session key is already approved for ${app.network}. Use filecoin grants request to request a Grant for it.`,
                details: {
                  address: updated.address,
                  state: 'approved',
                  scopes: activeScopes,
                },
                next: [
                  {
                    by: 'agent',
                    command: grantRequestCommand(
                      app.network,
                      groupOf(explicitNode)
                    ),
                    description:
                      'Request a group key Grant for the saved session key',
                  },
                ],
              })
            }
          }
          return ctx.ok(
            loginResult(
              app,
              updated,
              input.scopes ? read(input.scopes) : targetGrants
            )
          )
        }
      }
    }
  }

  const targetScopes =
    reauthScopes ??
    (session
      ? mergeScopes(savedScopes(session), input.scopes)
      : (input.scopes ?? (saved ? savedScopes(saved) : DEFAULT_SCOPES)))
  const existing = session !== undefined
  if (!session) {
    const privateKey = generatePrivateKey()
    const fromBlock = await getBlockNumber(app.client, { cacheTime: 0 })
    session = {
      privateKey,
      address: privateKeyToAccount(privateKey).address,
      scopes: targetScopes,
      ...(saved?.name ? { name: saved.name } : {}),
      ...(saved?.days == null ? {} : { days: saved.days }),
      fromBlock: fromBlock.toString(),
      createdAt: new Date().toISOString(),
    }
  }

  const reauthorizing = session.rootAddress !== undefined
  const alreadyHeldGrant =
    reauthorizing &&
    explicitNode !== undefined &&
    holdsGrant(session, explicitNode)
  const inherited = saved?.grantRequest?.node ?? widestNode(saved?.grants)
  const node =
    explicitNode ?? (existing ? session.grantRequest?.node : inherited)
  const nextGrantRequest =
    node !== undefined && session.grantRequest?.node !== node
      ? await requestGrant(session.privateKey as Hex, groupOf(node))
      : session.grantRequest
  const setsRequest = nextGrantRequest !== session.grantRequest

  const applyChanges = (base: StoredSession): StoredSession => {
    const { grantRequest, ...rest } = base
    const kept = setsRequest ? nextGrantRequest : grantRequest
    return {
      ...rest,
      scopes: reauthorizing
        ? targetScopes
        : mergeScopes(savedScopes(base), input.scopes),
      ...(reauthorizing
        ? {}
        : {
            name: input.name ?? base.name ?? DEFAULT_KEY_NAME,
            ...(input.days == null ? {} : { days: input.days }),
          }),
      ...(kept ? { grantRequest: kept } : {}),
    }
  }

  const pending = existing
    ? updateSession(app, session.address, applyChanges)
    : applyChanges(session)
  if (!existing) saveSession(app.config, app.network, pending)

  const url = authorizeUrl(app, pending, {
    name: input.name,
    days: input.days,
  })
  const asksGrant = pending.grantRequest !== undefined
  if (!wait) {
    throw loginPending(app.network, url, {
      grant: asksGrant,
      rootAddress: pending.rootAddress,
    })
  }

  const walletHint = pending.rootAddress
    ? ` with wallet ${pending.rootAddress}`
    : ''
  ctx.log(
    asksGrant
      ? `Approve the session key and issue the Grant in your browser${walletHint}:\n  ${url}`
      : `Approve the session key in your browser${walletHint}:\n  ${url}`
  )
  if (input.open && human) openBrowser(url)
  if (asksGrant && human) {
    // A progress event would stay on the status line under the paste prompt.
    ctx.log('Waiting for approval on chain…')
  } else {
    ctx.progress({ phase: 'login', message: 'Waiting for approval on chain' })
  }
  const state = await waitForAuthorization({
    client: app.client,
    root: pending.rootAddress ? getAddress(pending.rootAddress) : undefined,
    signer: getAddress(pending.address),
    scopes: savedScopes(pending),
    fromBlock: BigInt(pending.fromBlock),
    afterExpirations,
    timeoutMs: input.timeout * 1000,
    signal: ctx.signal,
  })
  if (state.status === 'pending') {
    throw loginPending(app.network, url, {
      grant: asksGrant,
      rootAddress: pending.rootAddress,
    })
  }
  let approved = saveApproval(app, pending.address, state)
  if (reauthorizing && (input.name !== undefined || input.days != null)) {
    approved = updateSession(app, pending.address, (latest) => ({
      ...latest,
      ...(input.name ? { name: input.name } : {}),
      ...(input.days == null ? {} : { days: input.days }),
    })) as ApprovedSession
  }
  const asked = pending.grantRequest?.node
  if (
    asksGrant &&
    asked !== undefined &&
    (promptGrant || explicitNode !== undefined) &&
    state.missing.length === 0 &&
    (alreadyHeldGrant || !holdsGrant(approved, asked))
  ) {
    const updated = await collectGrant(approved, asked, alreadyHeldGrant, false)
    return ctx.ok(loginResult(app, updated, state))
  }
  return ctx.ok(loginResult(app, approved, state))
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
  encrypt: boolean
  group?: string | undefined
}): void {
  if (!input.check) return
  const flags = ['scopes', 'name', 'days', 'encrypt', 'group'] as const
  for (const field of flags) {
    if (input[field] !== undefined && input[field] !== false) {
      throw invalidInput(
        `--check confirms the saved key as it is; drop --${field}.`,
        field
      )
    }
  }
}
