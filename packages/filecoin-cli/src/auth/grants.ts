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
import { isScopeId, type ScopeId } from './scopes.ts'
import {
  loginCommand,
  resolveCredentials,
  type SessionCredentials,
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
 * The `filecoin grants import` command that imports a Grant the user copied,
 * with a placeholder the agent replaces with the Grant text.
 */
export function grantImportCommand(network: Network): string {
  return `filecoin grants import --network ${network} <fgr1_…>`
}

/** Format `--group` for a shell command, using `--group=<val>` when `group` starts with `-`. */
function groupFlag(group: string): string {
  const quoted = shellQuote(group)
  return group.startsWith('-') ? `--group=${quoted}` : `--group ${quoted}`
}

/**
 * The `filecoin grants request` command that asks the console for a Grant of
 * `group`, or of the whole group key, for the saved approved session key.
 */
export function grantRequestCommand(network: Network, group?: string): string {
  const parts = [`filecoin grants request --network ${network}`]
  if (group != null) parts.push(groupFlag(group))
  return parts.join(' ')
}

/**
 * Quote `value` for a POSIX shell when it holds anything but letters, digits,
 * and `_ . / @ : , + = -`, so a group path with a space stays one argument.
 */
export function shellQuote(value: string): string {
  if (/^[\w./@:,+=-]+$/.test(value)) return value
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** The `--encrypt` or `--group` flag that asks for a Grant of `node`. */
export function grantFlag(node: string): string {
  const group = groupOf(node)
  return group == null ? '--encrypt' : groupFlag(group)
}

/** Options for {@link encryptCommand}. */
export type EncryptCommandOptions = {
  /** Add `--fresh`, to replace the saved key. */
  fresh?: boolean | undefined
  /** Scopes to pass as repeated `--scopes` flags. */
  scopes?: readonly ScopeId[] | undefined
}

/**
 * The `filecoin login` command that asks the console for a Grant of `group`,
 * or of the whole group key.
 */
export function encryptCommand(
  network: Network,
  group?: string,
  options: EncryptCommandOptions = {}
): string {
  const parts = [`filecoin login --network ${network}`]
  if (options.fresh) parts.push('--fresh')
  for (const scope of options.scopes ?? []) parts.push(`--scopes ${scope}`)
  parts.push(grantFlag(nodeOf(group)))
  return parts.join(' ')
}

/**
 * The scopes a new key needs to get a Grant, when the saved key's `scopes`
 * leave out `addPieces`: its known scopes and `addPieces`. Undefined when
 * they include it, or when the key lists none and so has the defaults.
 */
export function withAddPieces(
  scopes: readonly string[] | undefined
): ScopeId[] | undefined {
  const known = (scopes ?? []).filter(isScopeId)
  if (known.length === 0 || known.includes('addPieces')) return undefined
  return [...known, 'addPieces']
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
  /**
   * The saved key's scopes. A key without `addPieces` can't ask for a
   * Grant, so the step replaces it with one that has it, after the user
   * agrees.
   */
  scopes?: readonly string[] | undefined
  /**
   * Where the Grant came from. A `--grant` or `FILECOIN_GRANT` Grant gets a
   * `by: "user"` step, because `filecoin grants` doesn't replace it.
   */
  source?: 'config' | 'input' | undefined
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
  const { group, source = 'config' } = options
  const scopes = withAddPieces(options.scopes)
  const next: Next[] =
    source === 'input'
      ? [
          {
            by: 'user',
            description:
              'Have the wallet owner issue a Grant for this session key in the Filecoin Pay console, and pass it with --grant or FILECOIN_GRANT',
          },
        ]
      : error.code === 'wrong-group-key'
        ? [
            // Live Grants of another group key keep working, so the user
            // decides whether to replace the key that holds them.
            {
              by: 'user',
              description:
                'Decide whether to replace the saved session key, whose Grants open another group key, with a new key the wallet owner approves',
            },
            {
              by: 'agent',
              command: encryptCommand(network, group, { fresh: true, scopes }),
              description: 'Run after the user agrees',
            },
          ]
        : PASTE_REASONS.has(error.code)
          ? [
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
          : [
              {
                by: 'agent',
                command: grantRequestCommand(network, group),
                description:
                  'Ask the console for a new Grant, then relay the link it returns to the user',
              },
            ]
  return new CliError({
    code: ErrorCodes.grantRefused,
    message: error.message,
    details: { reason: error.code },
    next,
  })
}

/**
 * What the `grant_refused` step for a saved key needs. `node` is called only
 * when a Grant is refused, so a Grant that opens is decoded only by the
 * encryption package.
 */
export type Retry = {
  /** The Grant node to ask for again. */
  node?: (() => string | undefined) | undefined
  /** The saved key's scopes. */
  scopes?: readonly string[] | undefined
}

/** `grant_refused` for `error`, with the step that `retry` describes. */
function refusal(error: GrantError, network: Network, retry: Retry): CliError {
  const node = retry.node?.()
  return grantRefused(error, network, {
    group: node === undefined ? undefined : groupOf(node),
    scopes: retry.scopes,
  })
}

/**
 * Run `fn` and turn a refused Grant into `grant_refused`, and a session
 * value the encryption package refuses into `invalid_input`.
 */
async function refusing<T>(
  fn: () => T | Promise<T>,
  network: Network,
  retry: Retry = {}
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof GrantError) throw refusal(error, network, retry)
    if (error instanceof EncryptionError) throw invalidInput(error.message)
    throw error
  }
}

/**
 * Unix seconds as an ISO 8601 date, or undefined past the last date a
 * JavaScript `Date` holds. Keysmith accepts any safe integer as an expiry.
 */
export function isoDate(seconds: number): string | undefined {
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/**
 * The saved form of an opened Grant. Throws a `GrantError` (`bad-expires`)
 * for a Grant whose expiry no date can hold.
 */
export function storedGrant(info: GrantInfo): StoredGrant {
  const expiresAt = isoDate(info.expires)
  if (expiresAt === undefined) throw badExpires()
  return { text: info.text, node: nodeOf(info.group), expiresAt }
}

/** The refusal of a Grant whose expiry no date can hold. */
function badExpires(): GrantError {
  return new GrantError(
    'bad-expires',
    'This Grant expires after the last date filecoin can record. Get a new Grant.'
  )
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

/** The decoded chain of a Grant, read without checking its signatures. */
type GrantChain = ReturnType<typeof decodeGrantText>['delivery']['chain']

/**
 * The node a decoded Grant claims, when it is one `filecoin login` asks for:
 * `groupKey` or `group:<path>`, never a `piece:` node.
 */
function claimedNode(chain: GrantChain): string | undefined {
  const node = chain.links.at(-1)?.node
  return node === 'groupKey' || node?.startsWith('group:') ? node : undefined
}

/** The chain of a Grant, or undefined when it doesn't decode. */
function decodeChain(text: string): GrantChain | undefined {
  try {
    return decodeGrantText(text).delivery.chain
  } catch {
    return undefined
  }
}

/**
 * The node a Grant login asks for again after `text` is refused: the
 * session's open request, else the group key or group the Grant claims, else
 * the widest node the session holds.
 */
export function askedNode(
  session: Pick<StoredSession, 'grantRequest' | 'grants'>,
  text: string
): string | undefined {
  if (session.grantRequest) return session.grantRequest.node
  const chain = decodeChain(text)
  return (chain && claimedNode(chain)) ?? widestNode(session.grants)
}

/** The {@link Retry} of a Grant pasted for `session`. */
export function retryFor(
  session: Pick<StoredSession, 'grantRequest' | 'grants' | 'scopes'>,
  text: string
): Retry {
  return { node: () => askedNode(session, text), scopes: session.scopes }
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
  /** The `grant_refused` next step. */
  retry?: Retry | undefined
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
export function openPastedGrant(
  options: OpenPastedGrantOptions
): Promise<OpenedGrant> {
  const { app, session, text, retry, checkPinned = true } = options
  return refusing(
    async () => {
      const info = await openGrant(text, {
        sessionKey: session.privateKey as Hex,
        walletAddress: getAddress(session.rootAddress),
        chainId: app.chain.id,
        groupKeyId: checkPinned ? pinnedGroupKey(session) : undefined,
      })
      return { info, grant: storedGrant(info) }
    },
    app.network,
    retry
  )
}

/**
 * Merge a batch of opened Grants (all for one group key) into `session`.
 * Keeps the longest-lived Grant per node across the saved Grants and batch,
 * preferring a newly accepted Grant over a replay of an already-saved Grant
 * when expiries tie. Clears `grantRequest` only when a Grant that lands in the
 * final saved set (not an already-saved Grant) covers or narrows the requested
 * node. Saved Grants of another group key are dropped, since only expired ones
 * can remain once the Grants opened. Throws `grant_refused` when a live Grant
 * of another group key is saved.
 *
 * Returns the updated session alongside the Grants newly added or replaced in
 * the final saved set.
 */
export function withGrants(
  session: StoredSession,
  opened: readonly OpenedGrant[],
  network: Network,
  retry: (item: OpenedGrant) => Retry = () => ({})
): { session: StoredSession; saved: StoredGrant[] } {
  const first = opened[0]
  if (first === undefined) return { session, saved: [] }
  const groupKeyId = first.info.groupKeyId
  const pinned = pinnedGroupKey(session)
  if (pinned !== undefined && pinned !== groupKeyId) {
    throw refusal(
      new GrantError(
        'wrong-group-key',
        'This Grant is for another group key than the Grants saved with this session key.'
      ),
      network,
      retry(first)
    )
  }
  const before = session.groupKeyId === groupKeyId ? (session.grants ?? []) : []
  const beforeTexts = new Set(before.map((g) => g.text))
  const byNode = new Map(before.map((g) => [g.node, g]))
  for (const { grant } of opened) {
    const current = byNode.get(grant.node)
    if (current === undefined) {
      byNode.set(grant.node, grant)
      continue
    }
    const incomingExp = Date.parse(grant.expiresAt)
    const currentExp = Date.parse(current.expiresAt)
    if (
      incomingExp > currentExp ||
      (incomingExp === currentExp && !beforeTexts.has(grant.text))
    ) {
      byNode.delete(grant.node)
      byNode.set(grant.node, grant)
    }
  }
  const merged = [...byNode.values()]
  const saved = merged.filter((g) => !beforeTexts.has(g.text))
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
 * Returns `undefined` when unset, or the split Grant tokens (which may be
 * empty for explicit empty input like `--grant ""` or `{"grant":[]}`).
 */
export function parseInputGrants(
  raw: readonly string[] | undefined
): string[] | undefined {
  if (raw == null) return undefined
  return raw.flatMap((entry) => splitGrants(entry))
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
  const texts = parseInputGrants(app.credentials.grant)
  if (texts !== undefined) {
    const results = await Promise.all(
      texts.map((text) => openEnvGrant(app, credentials, text))
    )
    const opened = results.filter((r) => 'info' in r)
    // An expired Grant is the one to report: a new Grant fixes it.
    const first =
      results.find((r) => 'error' in r && r.error.code === 'expired') ??
      results[0]
    const fromInput = { source: 'input' } as const
    if (opened.length === 0) {
      throw first && 'error' in first
        ? grantRefused(first.error, app.network, fromInput)
        : grantRefused(
            new GrantError(
              'no-grant',
              'The supplied --grant / FILECOIN_GRANT holds no Grant.'
            ),
            app.network,
            fromInput
          )
    }
    const ids = new Set(opened.map((r) => r.info.groupKeyId))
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
      source: 'input',
      groupKeyId: [...ids][0] as string,
      grants: opened.map((r) => r.info.text),
    }
  }
  if (credentials.source !== 'config') return undefined
  const session = app.config.get(`sessions.${app.network}`)
  if (!(session?.groupKeyId && session.grants?.length)) return undefined
  return {
    source: 'config',
    groupKeyId: session.groupKeyId,
    grants: session.grants.map((grant) => grant.text),
  }
}

/**
 * Open one Grant of the session, keeping a refusal as a value. With
 * `groupKeyId`, a Grant of another group key is refused. A Grant whose
 * expiry no date can hold is refused as `bad-expires`.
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
    // Refused here too, so `resolveGrants` and `status` agree with --grant.
    if (isoDate(info.expires) === undefined) return { error: badExpires() }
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
  const inputTexts = parseInputGrants(app.credentials.grant)
  let source: 'input' | 'config'
  let texts: string[]
  let groupKeyId: string | undefined
  if (inputTexts === undefined) {
    if (credentials.source !== 'config') return undefined
    const session = app.config.get(`sessions.${app.network}`)
    if (!session?.grants?.length) return undefined
    source = 'config'
    texts = session.grants.map((grant) => grant.text)
    groupKeyId = session.groupKeyId
  } else {
    source = 'input'
    texts = inputTexts
    if (texts.length === 0) {
      return { source, grants: [{ state: 'refused', reason: 'no-grant' }] }
    }
  }
  // Open every Grant, then go through them in order, so the group key id is
  // the first valid Grant's, as resolveGrants takes it.
  const results = await Promise.all(
    texts.map((text) => openEnvGrant(app, credentials, text, groupKeyId))
  )
  const grants = results.map((result, i): GrantStatus => {
    if ('info' in result) {
      // Only a Grant that opens sets the group key id: openEnvGrant refuses
      // every other check, bad-expires included.
      const { info } = result
      groupKeyId ??= info.groupKeyId
      const known = {
        ...(info.group == null ? {} : { group: info.group }),
        expiresAt: isoDate(info.expires) as string,
      }
      if (info.groupKeyId !== groupKeyId) {
        return { ...known, state: 'refused', reason: 'wrong-group-key' }
      }
      return { ...known, state: 'valid' }
    }
    const { code } = result.error
    return {
      ...unverified(texts[i] ?? ''),
      state: code === 'expired' ? 'expired' : 'refused',
      ...(code === 'expired' ? {} : { reason: code }),
    }
  })
  return { source, ...(groupKeyId ? { groupKeyId } : {}), grants }
}

/**
 * The group and expiry a Grant claims, read without checking its
 * signatures, for a Grant that no longer opens. Empty when it doesn't decode.
 */
function unverified(text: string): Pick<GrantStatus, 'group' | 'expiresAt'> {
  const chain = decodeChain(text)
  if (!chain) return {}
  const node = claimedNode(chain)
  const group = node == null ? undefined : groupOf(node)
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
  const { group, groups, command = 'put' } = options
  const next: Next[] =
    reason === 'ambiguous-group'
      ? [
          {
            by: 'agent',
            description: `Run the same filecoin put again with --group set to one of: ${(groups ?? []).join(', ')}`,
          },
        ]
      : options.source === 'input'
        ? [
            {
              by: 'user',
              description: `Have the wallet owner issue a Grant for this session key${group == null ? '' : ` that covers group ${group}`} in the Filecoin Pay console, and pass it with --grant or FILECOIN_GRANT`,
            },
          ]
        : [
            {
              by: 'user',
              command: grantRequestCommand(network, group),
              description: `Get a Grant from the wallet owner: the command prints a console link to issue the Grant, then asks for it. Then run the same filecoin ${command} again`,
            },
          ]
  return new CliError({
    code: ErrorCodes.grantRequired,
    message,
    details: {
      reason,
      ...(reason === 'ambiguous-group' ? { groups: [...(groups ?? [])] } : {}),
    },
    next,
  })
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
  let held: HeldGrants | undefined
  try {
    held = await resolveGrants(app, credentials)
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
        { group, source: 'input' }
      )
    }
    throw error
  }
  const options = { group, source: held?.source ?? source }
  if (!held) {
    throw grantRequired(
      app.network,
      'no-grant',
      'This session key holds no group key Grant, which put --encrypt needs.',
      options
    )
  }
  const results = await Promise.all(
    held.grants.map((text) =>
      openEnvGrant(app, credentials, text, held.groupKeyId)
    )
  )
  const opened = results.flatMap((result) =>
    'info' in result ? [result.info] : []
  )
  if (opened.length === 0) {
    const errors = results.flatMap((result) =>
      'error' in result ? [result.error] : []
    )
    const [first] = errors
    if (first && !errors.some((error) => error.code === 'expired')) {
      throw grantRefused(first, app.network, {
        group,
        source: held.source === 'input' ? 'input' : 'config',
      })
    }
    throw grantRequired(
      app.network,
      'expired',
      "This session key's group key Grants have expired.",
      options
    )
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
  let held: HeldGrants | undefined
  try {
    held = await resolveGrants(app, credentials)
  } catch (error) {
    if (
      isCliError(error) &&
      error.code === ErrorCodes.grantRefused &&
      (error.details as { reason?: string } | undefined)?.reason === 'expired'
    ) {
      throw grantRequired(
        app.network,
        'expired',
        'The supplied --grant / FILECOIN_GRANT group key Grants have expired.',
        { source: 'input', command }
      )
    }
    throw error
  }
  if (!held) {
    throw grantRequired(
      app.network,
      'no-grant',
      command === 'share'
        ? 'This session key holds no group key Grant to share this upload with.'
        : 'This is an encrypted upload, and this session key holds no group key Grant to decrypt it with.',
      { source, command }
    )
  }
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
