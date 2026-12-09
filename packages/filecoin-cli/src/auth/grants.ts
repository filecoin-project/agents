import type { SessionCredentials as GrantSession } from '@filecoin-project/encryption/envelope'
import {
  EncryptionError,
  GrantError,
} from '@filecoin-project/encryption/errors'
import {
  decodeGrantText,
  type GrantInfo,
  grantLinkParams,
  openGrant,
  splitGrants,
} from '@filecoin-project/encryption/grant'
import {
  checkGroup,
  encryptedDataSetMetadata,
} from '@filecoin-project/encryption/group-key'
import { CliError, isCliError, type Next } from 'clipact'
import { getAddress, type Hex } from 'viem'
import type { App } from '../app.ts'
import type { GrantRequest, StoredGrant, StoredSession } from '../config.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import { DEFAULT_SCOPES, isScopeId, type ScopeId } from './scopes.ts'
import {
  grantImportCommand,
  loginCommand,
  logoutCommand,
  resolveCredentials,
  type SessionCredentials,
  shellQuote,
} from './session.ts'

/**
 * Group key Grants (`fgr1_…`): how `filecoin login --encrypt` and
 * `filecoin grants request` ask the Filecoin Pay console for one, how
 * `filecoin grants import` checks and saves Grants next to the session key,
 * and how other commands find the Grants a session holds in `config.json`,
 * `--grant`, or `FILECOIN_GRANT`. The key a Grant opens is never saved.
 *
 * @see ../../../../docs/filecoin/encryption.md#the-owner-wallet-signs-and-a-session-key-opens-a-grant
 * @module
 */

/** Maximum milliseconds JavaScript `Date` can represent. */
const MAX_DATE_MS = 8_640_000_000_000_000

/** The Grant node for a group path, or `groupKey` for the whole group key. */
export function nodeOf(group: string | undefined): string {
  return group == null ? 'groupKey' : `group:${group}`
}

/** The group path of a Grant node; undefined for the whole group key. */
export function groupOf(node: string): string | undefined {
  return node.startsWith('group:') ? node.slice('group:'.length) : undefined
}

/**
 * Whether a Grant for `held` opens `wanted`: a group key Grant opens every
 * group, and a group's Grant opens that group and every group beneath it.
 */
export function covers(held: string, wanted: string): boolean {
  if (held === 'groupKey') return true
  if (wanted === 'groupKey') return false
  return wanted === held || wanted.startsWith(`${held}/`)
}

/**
 * Check a `--group` path with Keysmith's rules, as the encryption package
 * applies them: names joined by `/`, each non-empty and without leading or
 * trailing whitespace. Returns the canonical path.
 */
export function checkGroupInput(group: string): string {
  try {
    return checkGroup(group)
  } catch (error) {
    throw invalidInput(
      error instanceof Error ? error.message : String(error),
      'group'
    )
  }
}

/**
 * The Grant parameters of the console link that asks for a Grant of `group`
 * (or of the whole group key) for this session key, with `maxdepth=0`: the
 * CLI never delegates onward.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 */
export async function requestGrant(
  privateKey: Hex,
  group: string | undefined
): Promise<GrantRequest> {
  const params = await grantLinkParams({
    sessionKey: privateKey,
    group,
    maxDepth: 0,
  })
  return {
    pubkey: params.pubkey ?? '',
    pubkeysig: params.pubkeysig ?? '',
    node: params.node ?? nodeOf(group),
    maxdepth: params.maxdepth ?? '0',
  }
}

/**
 * The `filecoin grants request` command that asks the console for a Grant of
 * `group`, or of the whole group key, for the saved approved session key.
 */
export function grantRequestCommand(network: Network, group?: string): string {
  const parts = [`filecoin grants request --network ${network}`]
  if (group != null) parts.push(`--group ${shellQuote(group)}`)
  return parts.join(' ')
}

/**
 * Scopes to spell out in a post-logout `filecoin login` step for a Grant:
 * omits `--scopes` when the saved scopes match {@link DEFAULT_SCOPES}.
 */
function postLogoutScopes(
  scopes: readonly string[] | undefined
): ScopeId[] | undefined {
  const known = (scopes ?? []).filter(isScopeId)
  if (
    known.length === 0 ||
    (new Set(known).size === DEFAULT_SCOPES.length &&
      DEFAULT_SCOPES.every((s) => known.includes(s)))
  ) {
    return undefined
  }
  return known
}

/**
 * Error returned when the session key is approved on chain and waiting for
 * the wallet owner to issue a group key Grant in the Filecoin Pay console.
 */
export function grantPending(
  network: Network,
  url: string,
  message?: string
): CliError {
  return new CliError({
    code: ErrorCodes.grantPending,
    message:
      message ??
      'The session key is waiting for a group key Grant from the Filecoin Pay console.',
    details: { url },
    next: [
      {
        by: 'user',
        description: `Open ${url}, issue the Grant with your wallet, and copy the Grant (fgr1_…) the console shows`,
      },
      {
        by: 'agent',
        command: grantImportCommand(network),
        description: 'Import the Grant the user copied',
      },
    ],
  })
}

/**
 * Grant checks that a fresh copy of the same Grant can fix. A Grant whose
 * signatures don't verify was most likely damaged in the copy, and the
 * encryption package's message asks for a new copy too.
 */
const PASTE_REASONS = new Set([
  'no-grant',
  'not-a-grant',
  'access-key-pasted',
  'share-link-pasted',
  'incomplete',
  'does-not-verify',
])

/** Options for {@link grantRefused}. */
export type GrantRefusedOptions = {
  /** The group the login asked for, kept in the step that asks again. */
  group?: string | undefined
  /** Saved key's scopes, kept in the post-logout `filecoin login` step for `wrong-group-key`. */
  scopes?: readonly string[] | undefined
  /**
   * Where the Grant came from. A `--grant` or `FILECOIN_GRANT` Grant gets a
   * `by: "user"` step, because `filecoin grants` doesn't replace it.
   */
  source?: 'config' | 'input' | undefined
}

/** Build `next` steps for a refused Grant. */
function grantRefusedNext(
  error: GrantError,
  network: Network,
  options: GrantRefusedOptions
): Next[] {
  const { group, source = 'config' } = options
  if (source === 'input') {
    return [
      {
        by: 'user',
        description:
          'Have the wallet owner issue a Grant for this session key in the Filecoin Pay console, and pass it with --grant or FILECOIN_GRANT',
      },
    ]
  }
  if (error.code === 'wrong-group-key') {
    return [
      {
        by: 'user',
        description:
          'Decide whether to log out of the saved session key, whose Grants open another group key, and authorize a new key',
      },
      {
        by: 'agent',
        command: logoutCommand(network),
        description: 'Run after the user agrees to forget the saved key',
      },
      {
        by: 'agent',
        command: loginCommand({
          network,
          scopes: postLogoutScopes(options.scopes),
          node: nodeOf(group),
        }),
        description: 'Authorize a new key and ask for the Grant',
      },
    ]
  }
  if (PASTE_REASONS.has(error.code)) {
    return [
      {
        by: 'user',
        description:
          'Copy the whole Grant (fgr1_…) again from the Filecoin Pay console',
      },
      {
        by: 'agent',
        command: grantImportCommand(network),
        description: 'Import the Grant the user copied',
      },
    ]
  }
  return [
    {
      by: 'agent',
      command: grantRequestCommand(network, group),
      description:
        'Ask the console for a new Grant, then relay the link it returns to the user',
    },
  ]
}

/**
 * `grant_refused` for a Grant that failed a check. The message is the
 * encryption package's, which names no secret. A paste that is cut short or
 * is something else gets a step to copy it again; any other refusal gets a
 * step that asks the console for a new Grant.
 */
export function grantRefused(
  error: GrantError,
  network: Network,
  options: GrantRefusedOptions = {}
): CliError {
  return new CliError({
    code: ErrorCodes.grantRefused,
    message: error.message,
    details: { reason: error.code },
    next: grantRefusedNext(error, network, options),
  })
}

/**
 * Unix seconds as an ISO 8601 date, clamped to JavaScript `Date` bounds so
 * extreme timestamps never throw `RangeError`. Returns undefined for non-finite
 * values.
 */
function isoDate(seconds: number): string | undefined {
  if (!Number.isFinite(seconds)) return undefined
  const ms = Math.min(Math.max(seconds * 1000, -MAX_DATE_MS), MAX_DATE_MS)
  return new Date(ms).toISOString()
}

/** The saved form of an opened Grant. */
export function storedGrant(info: GrantInfo): StoredGrant {
  return {
    text: info.text,
    node: nodeOf(info.group),
    expiresAt: isoDate(info.expires) ?? new Date(MAX_DATE_MS).toISOString(),
  }
}

/**
 * The node a new key asks for to replace these Grants: `groupKey` when any
 * Grant is for the whole group key, else the widest group, preferring one
 * that hasn't expired. Undefined without Grants.
 */
export function widestNode(
  grants: readonly StoredGrant[] | undefined,
  now = Date.now()
): string | undefined {
  if (!grants?.length) return undefined
  const live = grants.filter((grant) => Date.parse(grant.expiresAt) > now)
  const pool = live.length > 0 ? live : grants
  if (pool.some((grant) => grant.node === 'groupKey')) return 'groupKey'
  const depth = (node: string) => node.split('/').length
  return pool.reduce((widest, grant) =>
    depth(grant.node) < depth(widest.node) ? grant : widest
  ).node
}

/**
 * Whether the session holds a saved Grant that opens `node` and hasn't
 * expired. `now` is in milliseconds.
 */
export function holdsGrant(
  session: Pick<StoredSession, 'grants'>,
  node: string,
  now = Date.now()
): boolean {
  return (session.grants ?? []).some(
    (grant) => covers(grant.node, node) && Date.parse(grant.expiresAt) > now
  )
}

/**
 * The group key id that a session's saved Grants pin: the saved id while one
 * of them is still live. Expired Grants pin nothing, so a key whose Grants
 * all expired takes a Grant of a new group key. `now` is in milliseconds.
 */
export function pinnedGroupKey(
  session: Pick<StoredSession, 'grants' | 'groupKeyId'>,
  now = Date.now()
): string | undefined {
  const live = (session.grants ?? []).some(
    (grant) => Date.parse(grant.expiresAt) > now
  )
  return live ? session.groupKeyId : undefined
}

/** A pasted Grant that opened, with its saved form. */
export type OpenedGrant = { info: GrantInfo; grant: StoredGrant }

/** Options for {@link openPastedGrant}. */
export type OpenPastedGrantOptions = {
  app: App
  /** The approved session the Grant is for. */
  session: StoredSession & { rootAddress: string }
  /** The Grant as pasted. */
  text: string
  /** Explicit group for a `grant_refused` retry hint; defaults to `session.grantRequest?.node`. */
  group?: string | undefined
  /**
   * Check against the saved live Grants' group key while opening (default
   * `true`). Batch imports pass `false` so multi-group-key batches fail as a
   * mixed batch before checking the saved group key.
   */
  checkPinned?: boolean | undefined
}

/**
 * Open a pasted Grant for an approved session and check that it is for this
 * session key, the wallet that approved it, this network, and (when
 * `checkPinned` is true) the group key of the live Grants already saved.
 * Throws `grant_refused`.
 */
export async function openPastedGrant(
  options: OpenPastedGrantOptions
): Promise<OpenedGrant> {
  const { app, session, text, checkPinned = true } = options
  const group =
    options.group ??
    (session.grantRequest ? groupOf(session.grantRequest.node) : undefined)
  try {
    const info = await openGrant(text, {
      sessionKey: session.privateKey as Hex,
      walletAddress: getAddress(session.rootAddress),
      chainId: app.chain.id,
      groupKeyId: checkPinned ? pinnedGroupKey(session) : undefined,
    })
    return { info, grant: storedGrant(info) }
  } catch (error) {
    if (error instanceof GrantError) {
      throw grantRefused(error, app.network, { group, scopes: session.scopes })
    }
    if (error instanceof EncryptionError) throw invalidInput(error.message)
    throw error
  }
}

/**
 * Merge a batch of opened Grants (all for one group key) into `session`.
 * Keeps the longest-lived Grant per node across the saved Grants and batch.
 * Clears `grantRequest` only when a newly accepted Grant covers or narrows
 * the requested node. Saved Grants of another group key are dropped, since
 * only expired ones can remain once the Grants opened. Throws `grant_refused`
 * when a live Grant of another group key is saved.
 */
export function withGrants(
  session: StoredSession,
  opened: readonly OpenedGrant[],
  network: Network,
  group?: string
): { session: StoredSession; saved: StoredGrant[] } {
  const first = opened[0]
  if (first === undefined) return { session, saved: [] }
  const groupKeyId = first.info.groupKeyId
  const pinned = pinnedGroupKey(session)
  if (pinned !== undefined && pinned !== groupKeyId) {
    const hintGroup =
      group ??
      (session.grantRequest ? groupOf(session.grantRequest.node) : undefined)
    throw grantRefused(
      new GrantError(
        'wrong-group-key',
        'This Grant is for another group key than the Grants saved with this session key.'
      ),
      network,
      { group: hintGroup, scopes: session.scopes }
    )
  }
  const before = session.groupKeyId === groupKeyId ? (session.grants ?? []) : []
  const byNode = new Map(before.map((g) => [g.node, g]))
  const saved: StoredGrant[] = []
  for (const { grant } of opened) {
    const current = byNode.get(grant.node)
    if (
      current === undefined ||
      (grant.text !== current.text &&
        Date.parse(grant.expiresAt) >= Date.parse(current.expiresAt))
    ) {
      byNode.set(grant.node, grant)
      saved.push(grant)
    }
  }
  const merged = [...byNode.values()]
  const { grantRequest, ...rest } = session
  // The owner can narrow the requested node in the console, so a newly
  // accepted Grant at or below the request answers it as well as one that
  // covers it. Re-importing an already-saved or shorter-lived Grant keeps a
  // pending renewal request open.
  const answered =
    grantRequest != null &&
    saved.some(
      (g) =>
        covers(g.node, grantRequest.node) || covers(grantRequest.node, g.node)
    )
  return {
    session: {
      ...rest,
      ...(grantRequest && !answered ? { grantRequest } : {}),
      groupKeyId,
      grants: merged,
    },
    saved,
  }
}

/**
 * Normalize Grants supplied via `--grant`, `--input`, or `FILECOIN_GRANT`.
 * Returns `undefined` when unset; throws `invalid_input` when explicitly
 * supplied empty (such as `--grant ""` or `{"grant":[]}`) so an empty
 * override never falls back to saved Grants.
 */
export function parseInputGrants(
  raw: readonly string[] | undefined
): string[] | undefined {
  if (raw == null) return undefined
  const texts = raw.flatMap((entry) => splitGrants(entry))
  if (texts.length === 0) {
    throw invalidInput('No Grant was provided.', 'grant')
  }
  return texts
}

/** The Grants a session holds, as the encryption package's credentials take them. */
export type HeldGrants = {
  /** `input` for `--grant` or `FILECOIN_GRANT`, `config` for Grants saved with the session key. */
  source: 'input' | 'config'
  /** The group key id every Grant is for. */
  groupKeyId: string
  /** The Grant texts. */
  grants: string[]
}

/** Raw Grant texts loaded from `--grant`/`FILECOIN_GRANT` or `config.json`. */
type GrantSource =
  | { source: 'input'; texts: string[] }
  | { source: 'config'; texts: string[]; groupKeyId?: string | undefined }

/** Load Grant texts from explicit input or the saved config session. */
function loadGrantSource(
  app: App,
  credentials: SessionCredentials
): GrantSource | undefined {
  const inputTexts = parseInputGrants(app.credentials.grant)
  if (inputTexts !== undefined) return { source: 'input', texts: inputTexts }
  if (credentials.source !== 'config') return undefined
  const session = app.config.get(`sessions.${app.network}`)
  if (!session?.grants?.length) return undefined
  return {
    source: 'config',
    texts: session.grants.map((grant) => grant.text),
    groupKeyId: session.groupKeyId,
  }
}

/** Open supplied `--grant` / `FILECOIN_GRANT` tokens once and verify one group key. */
async function openInputGrants(
  app: App,
  credentials: SessionCredentials,
  texts: readonly string[]
): Promise<{ held: HeldGrants; opened: GrantInfo[] }> {
  const results = await Promise.all(
    texts.map((text) => openEnvGrant(app, credentials, text))
  )
  const opened = results.flatMap((r) => ('info' in r ? [r.info] : []))
  const fromInput = { source: 'input' } as const
  if (opened.length === 0) {
    // An expired Grant is the one to report: a new Grant fixes it.
    const first =
      results.find((r) => 'error' in r && r.error.code === 'expired') ??
      results[0]
    if (first && 'error' in first) {
      throw grantRefused(first.error, app.network, fromInput)
    }
    throw invalidInput('No Grant was provided.', 'grant')
  }
  const ids = new Set(opened.map((info) => info.groupKeyId))
  if (ids.size > 1) {
    throw grantRefused(
      new GrantError(
        'wrong-group-key',
        'The supplied --grant / FILECOIN_GRANT holds Grants of more than one group key.'
      ),
      app.network,
      fromInput
    )
  }
  return {
    held: {
      source: 'input',
      groupKeyId: [...ids][0] as string,
      grants: opened.map((info) => info.text),
    },
    opened,
  }
}

/**
 * Find the Grants of the session in use: `--grant` or `FILECOIN_GRANT`
 * (repeatable or comma-separated `fgr1_…` Grants), then the Grants saved
 * with the session key in `config.json`. For supplied Grants, the group key
 * id comes from the Grants themselves: each is opened against the session
 * key, its owner, and the network, and those that open must share one group
 * key. Returns undefined when the session holds no Grant. Throws
 * `grant_refused` when none of the supplied Grants opens, or when they
 * disagree.
 */
export async function resolveGrants(
  app: App,
  credentials: SessionCredentials
): Promise<HeldGrants | undefined> {
  const loaded = loadGrantSource(app, credentials)
  if (!loaded) return undefined
  if (loaded.source === 'input') {
    return (await openInputGrants(app, credentials, loaded.texts)).held
  }
  if (!loaded.groupKeyId) return undefined
  return {
    source: 'config',
    groupKeyId: loaded.groupKeyId,
    grants: loaded.texts,
  }
}

/**
 * Open one Grant of the session, keeping a refusal as a value. With
 * `groupKeyId`, a Grant of another group key is refused.
 */
async function openEnvGrant(
  app: App,
  credentials: SessionCredentials,
  text: string,
  groupKeyId?: string
): Promise<{ info: GrantInfo } | { error: GrantError }> {
  try {
    const info = await openGrant(text, {
      sessionKey: credentials.privateKey,
      walletAddress: credentials.rootAddress,
      chainId: app.chain.id,
      groupKeyId,
    })
    return { info }
  } catch (error) {
    if (error instanceof GrantError) return { error }
    if (error instanceof EncryptionError) throw invalidInput(error.message)
    throw error
  }
}

/** One Grant as `filecoin status` reports it. */
export type GrantStatus = {
  /** The group it opens; absent for the whole group key or an unreadable Grant. */
  group?: string
  /** When it stops opening, as an ISO 8601 date, when the Grant says. */
  expiresAt?: string
  /** `valid` when it opens now; otherwise `expired` or `refused`. */
  state: 'valid' | 'expired' | 'refused'
  /** The check a refused Grant failed. */
  reason?: string
}

/** What `filecoin status` and `filecoin grants ls` report about a session's Grants. */
export type GrantsStatus = {
  source: 'input' | 'config'
  groupKeyId?: string
  grants: GrantStatus[]
}

/**
 * Describe the Grants of the session in use for `filecoin status` and
 * `filecoin grants ls`, opening each one against the session key, its owner,
 * and the network. Never throws for a Grant that fails a check: it reports
 * it as `expired` or `refused`. Returns undefined when the session holds no
 * Grant.
 */
export async function describeGrants(
  app: App,
  credentials: SessionCredentials
): Promise<GrantsStatus | undefined> {
  const loaded = loadGrantSource(app, credentials)
  if (!loaded) return undefined
  let groupKeyId = loaded.source === 'config' ? loaded.groupKeyId : undefined
  // Open every Grant, then go through them in order, so the group key id is
  // the first valid Grant's, as resolveGrants takes it.
  const results = await Promise.all(
    loaded.texts.map((text) => openEnvGrant(app, credentials, text, groupKeyId))
  )
  const grants = results.map((result, i): GrantStatus => {
    if ('info' in result) {
      const { info } = result
      groupKeyId ??= info.groupKeyId
      const expiresAt = isoDate(info.expires)
      const known = {
        ...(info.group == null ? {} : { group: info.group }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      }
      if (info.groupKeyId !== groupKeyId) {
        return { ...known, state: 'refused', reason: 'wrong-group-key' }
      }
      return { ...known, state: 'valid' }
    }
    const { code } = result.error
    return {
      ...unverified(loaded.texts[i] ?? ''),
      state: code === 'expired' ? 'expired' : 'refused',
      ...(code === 'expired' ? {} : { reason: code }),
    }
  })
  return {
    source: loaded.source,
    ...(groupKeyId ? { groupKeyId } : {}),
    grants,
  }
}

/**
 * The group and expiry a Grant claims, read without checking its
 * signatures, for a Grant that no longer opens. Empty when it doesn't decode.
 */
function unverified(text: string): Pick<GrantStatus, 'group' | 'expiresAt'> {
  let chain: ReturnType<typeof decodeGrantText>['delivery']['chain']
  try {
    chain = decodeGrantText(text).delivery.chain
  } catch {
    return {}
  }
  const node = chain.links.at(-1)?.node
  const group = node?.startsWith('group:') ? groupOf(node) : undefined
  const expiresAt = isoDate(chain.expires)
  return {
    ...(group == null ? {} : { group }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

/** Why `put --encrypt` has no Grant to write with, or `get` none to read with. */
export type GrantRequiredReason =
  | 'no-grant'
  | 'expired'
  | 'no-grant-for-group'
  | 'ambiguous-group'

/** Options for {@link grantRequired}. */
export type GrantRequiredOptions = {
  /** The group `--group` named. */
  group?: string | undefined
  /** Where the Grants came from; `input` gets a step to pass `--grant` or `FILECOIN_GRANT`. */
  source?: 'input' | 'config' | undefined
  /** The groups the held Grants cover, for `ambiguous-group`. */
  groups?: readonly string[] | undefined
  /** The command to run again once the user has a Grant; default `put`. */
  command?: 'put' | 'get' | 'share' | undefined
}

/** Build `next` steps when no Grant applies. */
function grantRequiredNext(
  network: Network,
  reason: GrantRequiredReason,
  options: GrantRequiredOptions
): Next[] {
  const { group, groups, command = 'put' } = options
  if (reason === 'ambiguous-group') {
    return [
      {
        by: 'agent',
        description: `Run the same filecoin put again with --group set to one of: ${(groups ?? []).join(', ')}`,
      },
    ]
  }
  if (options.source === 'input') {
    return [
      {
        by: 'user',
        description: `Have the wallet owner issue a Grant for this session key${group == null ? '' : ` that covers group ${group}`} in the Filecoin Pay console, and pass it with --grant or FILECOIN_GRANT`,
      },
    ]
  }
  return [
    {
      by: 'user',
      command: grantRequestCommand(network, group),
      description: `Get a Grant from the wallet owner: the command prints a console link to issue the Grant, then asks for it. Then run the same filecoin ${command} again`,
    },
  ]
}

/**
 * `grant_required`: no Grant the session holds writes where `put --encrypt`
 * asked to, or opens what `get` downloads. Neither command starts a login
 * itself, so the step to get a Grant is the user's. Several groups and no
 * `--group` get a step to name one.
 */
export function grantRequired(
  network: Network,
  reason: GrantRequiredReason,
  message: string,
  options: GrantRequiredOptions = {}
): CliError {
  return new CliError({
    code: ErrorCodes.grantRequired,
    message,
    details: {
      reason,
      ...(reason === 'ambiguous-group'
        ? { groups: [...(options.groups ?? [])] }
        : {}),
    },
    next: grantRequiredNext(network, reason, options),
  })
}

/**
 * Resolve Grants for `put`, `get`, or `share`, turning expired supplied Grants
 * into `grant_required` (`expired`) and preserving opened `GrantInfo` for
 * supplied tokens so `grantForPut` never opens them twice.
 */
async function resolveActiveGrants(
  app: App,
  credentials: SessionCredentials,
  options: Pick<GrantRequiredOptions, 'group' | 'command'>
): Promise<{ held: HeldGrants; opened?: GrantInfo[] } | undefined> {
  const loaded = loadGrantSource(app, credentials)
  if (!loaded) return undefined
  if (loaded.source === 'config') {
    if (!loaded.groupKeyId) return undefined
    return {
      held: {
        source: 'config',
        groupKeyId: loaded.groupKeyId,
        grants: loaded.texts,
      },
    }
  }
  try {
    return await openInputGrants(app, credentials, loaded.texts)
  } catch (error) {
    // Expired supplied Grants are missing, as expired saved ones are.
    if (
      isCliError(error) &&
      error.code === ErrorCodes.grantRefused &&
      (error.details as { reason?: string } | undefined)?.reason === 'expired'
    ) {
      throw grantRequired(
        app.network,
        'expired',
        'The supplied --grant / FILECOIN_GRANT group key Grants have expired.',
        { ...options, source: 'input' }
      )
    }
    throw error
  }
}

/** What an encrypted put writes with, from {@link grantForPut}. */
export type PutGrant = {
  /** The Grants, as the encryption package's credentials take them. */
  held: HeldGrants
  /** The group the upload is written under; undefined for the group key's root. */
  group: string | undefined
  /** `foc/enc`, `foc/gkid`, and `foc/kc` for the data sets of both copies. */
  dataSetMetadata: Record<string, string>
}

/**
 * Find the Grant `put --encrypt` writes with, before it reads any input, and
 * fail fast with `grant_required` when there is none. A Grant covers `group`
 * when it is for the whole group key, that group, or a group above it.
 * Without `group`, the session must hold a Grant for the whole group key, or
 * Grants for one group only, as the encryption package picks them. Grants
 * that no longer open count as missing, as `expired` when one has expired.
 * The Grants are opened again when the put encrypts.
 */
export async function grantForPut(
  app: App,
  credentials: SessionCredentials,
  group: string | undefined
): Promise<PutGrant> {
  // A session key from FILECOIN_SESSION_KEY can't save Grants to config.json,
  // so its steps say to pass --grant or FILECOIN_GRANT, with or without a Grant held.
  const source = credentials.source === 'env' ? 'input' : undefined
  const resolved = await resolveActiveGrants(app, credentials, { group })
  const options = { group, source: resolved?.held.source ?? source }
  if (!resolved) {
    throw grantRequired(
      app.network,
      'no-grant',
      'This session key holds no group key Grant, which put --encrypt needs.',
      options
    )
  }
  const { held } = resolved
  let opened = resolved.opened
  if (!opened) {
    const results = await Promise.all(
      held.grants.map((text) =>
        openEnvGrant(app, credentials, text, held.groupKeyId)
      )
    )
    opened = results.flatMap((result) =>
      'info' in result ? [result.info] : []
    )
    if (opened.length === 0) {
      const errors = results.flatMap((result) =>
        'error' in result ? [result.error] : []
      )
      const [first] = errors
      if (first && !errors.some((error) => error.code === 'expired')) {
        throw grantRefused(first, app.network, { group, source: held.source })
      }
      throw grantRequired(
        app.network,
        'expired',
        "This session key's group key Grants have expired.",
        options
      )
    }
  }
  let written: string | undefined = group
  if (group == null) {
    const groups = [...new Set(opened.map((info) => info.group))]
    if (!groups.includes(undefined) && groups.length > 1) {
      const named = groups.filter((g): g is string => g != null).sort()
      throw grantRequired(
        app.network,
        'ambiguous-group',
        `This session key holds Grants for several groups (${named.join(', ')}); pass --group to choose one.`,
        { ...options, groups: named }
      )
    }
    written = groups.includes(undefined) ? undefined : groups[0]
  } else if (
    !opened.some((info) => covers(nodeOf(info.group), nodeOf(group)))
  ) {
    throw grantRequired(
      app.network,
      'no-grant-for-group',
      `None of this session key's Grants covers group ${group}.`,
      options
    )
  }
  const [info] = opened as [GrantInfo, ...GrantInfo[]]
  return {
    held,
    group: written,
    dataSetMetadata: encryptedDataSetMetadata(
      { owner: info.owner, groupKeyId: info.groupKeyId },
      info.commitment
    ),
  }
}

/** What `get` decrypts with, from {@link grantsForGet}. */
export type GetGrants = {
  /** The session key and its Grants, as the encryption package takes them. */
  session: GrantSession
  /** Where the Grants came from. */
  source: 'input' | 'config'
}

/**
 * The session key and Grants that `get` or `share` opens an encrypted upload
 * with. Throws `auth_required` without a session key, and `grant_required`
 * when the session holds no Grant, or only expired ones. Whether a Grant
 * opens the upload is known only from the envelope's labels, when the key
 * resolver runs.
 */
export async function grantsForGet(
  app: App,
  command: 'get' | 'share' = 'get'
): Promise<GetGrants> {
  const credentials = resolveCredentials(app)
  if (!credentials) {
    throw new CliError({
      code: ErrorCodes.authRequired,
      message:
        command === 'share'
          ? 'Sharing an encrypted upload needs a session key with a group key Grant.'
          : 'This is an encrypted upload. Decrypting it needs a session key with a group key Grant.',
      next: [
        {
          by: 'agent',
          command: loginCommand({ network: app.network, node: 'groupKey' }),
          description:
            'Start a login that asks for a Grant, then relay the approval link it returns to the user',
        },
      ],
    })
  }
  const source = credentials.source === 'env' ? 'input' : undefined
  const resolved = await resolveActiveGrants(app, credentials, { command })
  if (!resolved) {
    throw grantRequired(
      app.network,
      'no-grant',
      command === 'share'
        ? 'This session key holds no group key Grant to share this upload with.'
        : 'This is an encrypted upload, and this session key holds no group key Grant to decrypt it with.',
      { source, command }
    )
  }
  const { held } = resolved
  // Saved Grants record their expiry, so expired ones fail before the
  // download, as expired FILECOIN_GRANT Grants do.
  const saved = app.config.get(`sessions.${app.network}`)?.grants ?? []
  if (
    held.source === 'config' &&
    !saved.some((grant) => Date.parse(grant.expiresAt) > Date.now())
  ) {
    throw grantRequired(
      app.network,
      'expired',
      "This session key's group key Grants have expired.",
      { command }
    )
  }
  return {
    session: {
      sessionKey: credentials.privateKey,
      walletAddress: credentials.rootAddress,
      chainId: app.chain.id,
      groupKeyId: held.groupKeyId,
      grants: held.grants,
    },
    source: held.source,
  }
}
