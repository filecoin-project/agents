import {
  EncryptionError,
  GrantError,
} from '@filecoin-project/encryption/errors'
import {
  decodeGrantText,
  type GrantInfo,
  grantLinkParams,
  openGrant,
  precheckGrant,
  splitGrants,
} from '@filecoin-project/encryption/grant'
import { checkGroup } from '@filecoin-project/encryption/group-key'
import { CliError, type Next } from 'clipact'
import { getAddress, type Hex } from 'viem'
import type { App } from '../app.ts'
import type { GrantRequest, StoredGrant, StoredSession } from '../config.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import type { SessionCredentials } from './session.ts'

/**
 * Group key Grants (`fgr1_…`): how `filecoin login` asks the Filecoin Pay
 * console for one, checks the text the owner copies back, and saves it next
 * to the session key, and how other commands find the Grants a session holds
 * in `config.json` or `FILECOIN_GRANT`. The key a Grant opens is never saved.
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
 * The `filecoin login` command that imports a Grant the user copied, with a
 * placeholder the agent replaces with the Grant text.
 */
export function grantCommand(network: Network): string {
  return `filecoin login --network ${network} --grant <fgr1_…>`
}

/** The `filecoin login` command that asks the console for a Grant. */
export function encryptCommand(network: Network, group?: string): string {
  return group == null
    ? `filecoin login --network ${network} --encrypt`
    : `filecoin login --network ${network} --group ${group}`
}

/**
 * The `next` steps of a login that waits for a Grant: the user approves in
 * the console and copies the Grant it shows, then the agent imports it.
 */
export function grantSteps(network: Network, url: string): Next[] {
  return [
    {
      by: 'user',
      description: `Open ${url}, approve with your wallet, and copy the Grant (fgr1_…) the console shows`,
    },
    {
      by: 'agent',
      command: grantCommand(network),
      description:
        'Import the Grant the user copied; this also confirms the approval',
    },
  ]
}

/** Grant checks that a fresh copy of the same Grant can fix. */
const PASTE_REASONS = new Set([
  'no-grant',
  'not-a-grant',
  'access-key-pasted',
  'share-link-pasted',
  'incomplete',
])

/**
 * `grant_refused` for a Grant that failed a check. The message is the
 * encryption package's, which names no secret. A paste that is cut short or
 * is something else gets a step to copy it again; any other refusal gets a
 * step that asks the console for a new Grant.
 */
export function grantRefused(
  error: GrantError,
  network: Network,
  group?: string
): CliError {
  const next: Next[] = PASTE_REASONS.has(error.code)
    ? [
        {
          by: 'user',
          description:
            'Copy the whole Grant (fgr1_…) again from the Filecoin Pay console',
        },
        {
          by: 'agent',
          command: grantCommand(network),
          description: 'Import the Grant the user copied',
        },
      ]
    : [
        {
          by: 'agent',
          command: encryptCommand(network, group),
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
 * Run `fn` and turn a refused Grant into `grant_refused`, and a session
 * value the encryption package refuses into `invalid_input`.
 */
async function refusing<T>(
  fn: () => T | Promise<T>,
  network: Network,
  group?: string
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof GrantError) throw grantRefused(error, network, group)
    if (error instanceof EncryptionError) throw invalidInput(error.message)
    throw error
  }
}

/**
 * The checks a Grant passes before the owner's approval is known: it decodes,
 * names this session key as its bearer, and hasn't expired.
 */
export function precheck(text: string, privateKey: Hex, network: Network) {
  return refusing(() => precheckGrant(text, privateKey), network)
}

/** The saved form of an opened Grant. */
export function storedGrant(info: GrantInfo): StoredGrant {
  return {
    text: info.text,
    node: nodeOf(info.group),
    expiresAt: new Date(info.expires * 1000).toISOString(),
  }
}

/** Add `grant` to `grants`, replacing a saved Grant of the same node. */
export function mergeGrant(
  grants: readonly StoredGrant[],
  grant: StoredGrant
): StoredGrant[] {
  return [...grants.filter((g) => g.node !== grant.node), grant]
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

/** Options for {@link importGrant}. */
export type ImportGrantOptions = {
  app: App
  /** The approved session the Grant is for. */
  session: StoredSession & { rootAddress: string }
  /** The Grant as pasted. */
  text: string
}

/**
 * Open a pasted Grant for an approved session and check that it is for this
 * session key, the wallet that approved it, this network, and the group key
 * of the Grants already saved. Returns the session with the Grant merged in by
 * node, and without the request it answers. Throws `grant_refused`.
 */
export async function importGrant(
  options: ImportGrantOptions
): Promise<{ session: StoredSession; info: GrantInfo }> {
  const { app, session, text } = options
  const info = await refusing(
    () =>
      openGrant(text, {
        sessionKey: session.privateKey as Hex,
        walletAddress: getAddress(session.rootAddress),
        chainId: app.chain.id,
        groupKeyId: session.grants?.length ? session.groupKeyId : undefined,
      }),
    app.network
  )
  const grant = storedGrant(info)
  const { grantRequest, ...rest } = session
  const answered = grantRequest != null && covers(grant.node, grantRequest.node)
  return {
    info,
    session: {
      ...rest,
      ...(grantRequest && !answered ? { grantRequest } : {}),
      groupKeyId: info.groupKeyId,
      grants: mergeGrant(session.grants ?? [], grant),
    },
  }
}

/** The Grants a session holds, as the encryption package's credentials take them. */
export type HeldGrants = {
  /** `env` for `FILECOIN_GRANT`, `config` for Grants saved by `filecoin login`. */
  source: 'env' | 'config'
  /** The group key id every Grant is for. */
  groupKeyId: string
  /** The Grant texts. */
  grants: string[]
}

/**
 * Find the Grants of the session in use: `FILECOIN_GRANT` (one or
 * comma-separated `fgr1_…` Grants), then the Grants that `filecoin login`
 * saved with the session key. For `FILECOIN_GRANT`, the group key id comes
 * from the Grants themselves: each is opened against the session key, its
 * owner, and the network, and those that open must share one group key.
 * Returns undefined when the session holds no Grant. Throws `grant_refused`
 * when none of the `FILECOIN_GRANT` Grants opens, or when they disagree.
 */
export async function resolveGrants(
  app: App,
  credentials: SessionCredentials
): Promise<HeldGrants | undefined> {
  const env = app.credentials.grant
  if (env != null && env.trim() !== '') {
    const texts = splitGrants(env)
    const results = await Promise.all(
      texts.map((text) => openEnvGrant(app, credentials, text))
    )
    const opened = results.filter((r) => 'info' in r)
    const [first] = results
    if (opened.length === 0) {
      throw first && 'error' in first
        ? grantRefused(first.error, app.network)
        : grantRefused(
            new GrantError('no-grant', 'FILECOIN_GRANT holds no Grant.'),
            app.network
          )
    }
    const ids = new Set(opened.map((r) => r.info.groupKeyId))
    if (ids.size > 1) {
      throw grantRefused(
        new GrantError(
          'wrong-group-key',
          'FILECOIN_GRANT holds Grants of more than one group key.'
        ),
        app.network
      )
    }
    return {
      source: 'env',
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

/** Open one `FILECOIN_GRANT` Grant, keeping a refusal as a value. */
async function openEnvGrant(
  app: App,
  credentials: SessionCredentials,
  text: string
): Promise<{ info: GrantInfo } | { error: GrantError }> {
  try {
    return {
      info: await openGrant(text, {
        sessionKey: credentials.privateKey,
        walletAddress: credentials.rootAddress,
        chainId: app.chain.id,
      }),
    }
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

/** What `filecoin status` reports about a session's Grants. */
export type GrantsStatus = {
  source: 'env' | 'config'
  groupKeyId?: string
  grants: GrantStatus[]
}

/**
 * Describe the Grants of the session in use for `filecoin status`, opening
 * each one against the session key, its owner, and the network. Never
 * throws for a Grant that fails a check: it reports it as `expired` or
 * `refused`. Returns undefined when the session holds no Grant.
 */
export async function describeGrants(
  app: App,
  credentials: SessionCredentials
): Promise<GrantsStatus | undefined> {
  const env = app.credentials.grant
  let source: 'env' | 'config'
  let texts: string[]
  let groupKeyId: string | undefined
  if (env != null && env.trim() !== '') {
    source = 'env'
    texts = splitGrants(env)
  } else {
    if (credentials.source !== 'config') return undefined
    const session = app.config.get(`sessions.${app.network}`)
    if (!session?.grants?.length) return undefined
    source = 'config'
    texts = session.grants.map((grant) => grant.text)
    groupKeyId = session.groupKeyId
  }
  const grants = await Promise.all(
    texts.map(async (text): Promise<GrantStatus> => {
      const result = await openEnvGrant(app, credentials, text)
      if ('info' in result) {
        groupKeyId ??= result.info.groupKeyId
        const stored = storedGrant(result.info)
        const group = groupOf(stored.node)
        return {
          ...(group == null ? {} : { group }),
          expiresAt: stored.expiresAt,
          state: 'valid',
        }
      }
      return {
        ...unverified(text),
        state: result.error.code === 'expired' ? 'expired' : 'refused',
        ...(result.error.code === 'expired'
          ? {}
          : { reason: result.error.code }),
      }
    })
  )
  return { source, ...(groupKeyId ? { groupKeyId } : {}), grants }
}

/**
 * The group and expiry a Grant claims, read without checking its
 * signatures, for a Grant that no longer opens. Empty when it doesn't decode.
 */
function unverified(text: string): Pick<GrantStatus, 'group' | 'expiresAt'> {
  try {
    const { chain } = decodeGrantText(text).delivery
    const node = chain.links.at(-1)?.node
    const group = node == null ? undefined : groupOf(node)
    const date = new Date(chain.expires * 1000)
    return {
      ...(group == null ? {} : { group }),
      ...(Number.isNaN(date.getTime())
        ? {}
        : { expiresAt: date.toISOString() }),
    }
  } catch {
    return {}
  }
}
