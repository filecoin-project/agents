import { setTimeout as sleep } from 'node:timers/promises'
import type { FilecoinChain } from '@filoz/synapse-core/chains'
import {
  type Expirations,
  FwssPermissions,
  findAuthorizers,
  getExpirations,
} from '@filoz/synapse-core/session-key'
import type { Address, Client, Transport } from 'viem'
import type { Network } from '../network.ts'
import { APPLICATION_SOURCE } from '../source.ts'
import { formatUsdfc } from '../usdfc.ts'
import { SCOPE_IDS } from './scope-ids.ts'
import { type ScopeId, toPermissions } from './scopes.ts'

/** Read client for the target chain. */
type ChainClient = Client<Transport, FilecoinChain>

/**
 * Filecoin Pay console page that reviews a CLI's request: a session key, the
 * Warm Storage approval, and a deposit, each as its own step.
 */
const SETUP_PATH = '/console/setup'

/** Filecoin Pay console page that lists and revokes session keys. */
const SESSION_KEYS_PATH = '/console/session-keys'

/**
 * Filecoin Pay console home: the connected wallet's funds, services, and
 * approvals. It follows the wallet's network, so its link has no `network`.
 */
const CONSOLE_PATH = '/console'

/**
 * Who runs the CLI, for the console's link analytics. Without tags, as when
 * the user opts out, a link carries no `utm_*` parameters.
 */
export type LinkTags = {
  /** An agent name, `human`, or `automation`; sent as `utm_content`. */
  driver?: string | undefined
}

/** The flow that printed a console link, sent as `utm_term`. */
type LinkFlow = 'login' | 'fund' | 'revoke' | 'console'

/**
 * Add the console's analytics tags to `url`: `utm_source=filecoin-cli`,
 * `utm_medium=cli`, the flow as `utm_term`, and the driver as `utm_content`.
 * The values match filecoin-pin's, so the console can compare the two CLIs.
 * `utm_campaign` is left for marketing campaigns.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/master/src/core/session/console-url.ts
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/funnel-analytics.ts
 */
function tagged(url: URL, tags: LinkTags | undefined, flow: LinkFlow): string {
  if (tags) {
    url.searchParams.set('utm_source', APPLICATION_SOURCE)
    url.searchParams.set('utm_medium', 'cli')
    url.searchParams.set('utm_term', flow)
    if (tags.driver) url.searchParams.set('utm_content', tags.driver)
  }
  return url.toString()
}

/**
 * Start a setup link that requires the unlimited Warm Storage approval.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 * @see https://github.com/FilOzone/synapse-sdk/blob/master/packages/synapse-core/src/pay/is-fwss-max-approved.ts
 */
function setupUrl(consoleUrl: string, network: Network): URL {
  const url = new URL(SETUP_PATH, consoleUrl)
  url.searchParams.set('network', network)
  // synapse-core counts Warm Storage as approved only without spending
  // limits; without this, the console accepts any approval.
  url.searchParams.set('approval', 'unlimited')
  return url
}

/** Options for {@link buildAuthorizeUrl}. */
export type AuthorizeUrlOptions = {
  consoleUrl: string
  /** Session key address to authorize or issue a Grant to. */
  address: Address
  /** Scopes to authorize; omit on a Grant-only link to skip the session-key step. */
  scopes?: readonly ScopeId[] | undefined
  network: Network
  /** Session-key name, recorded on chain as the authorization's origin. */
  name?: string | undefined
  /** Days until the authorization (or Grant) expires; the console defaults to 30. */
  days?: number | undefined
  /**
   * The Grant parameters (`pubkey`, `pubkeysig`, `node`, `maxdepth`) of a
   * login that asks for a group key Grant, from `grantLinkParams`.
   */
  grant?: Readonly<Record<string, string>> | undefined
  /** Analytics tags; leave out for an untagged link. */
  tags?: LinkTags | undefined
}

/**
 * Build the Filecoin Pay console setup link that asks the wallet owner to
 * authorize a session key, issue a group key Grant, or both. When `scopes` is
 * omitted alongside `grant`, `/console/setup` skips the session-key step and
 * goes straight to Grant issuance. The address is lowercased because the
 * console rejects an invalid mixed-case checksum and accepts all-lowercase
 * input.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 */
export function buildAuthorizeUrl(options: AuthorizeUrlOptions): string {
  const url = setupUrl(options.consoleUrl, options.network)
  url.searchParams.set('authorize', options.address.toLowerCase())
  if (options.scopes?.length) {
    url.searchParams.set('scopes', options.scopes.join(','))
  }
  if (options.name) url.searchParams.set('name', options.name)
  if (options.days != null) url.searchParams.set('days', String(options.days))
  for (const [name, value] of Object.entries(options.grant ?? {})) {
    url.searchParams.set(name, value)
  }
  return tagged(url, options.tags, 'login')
}

/** Options for {@link buildRevokeUrl}. */
export type RevokeUrlOptions = {
  consoleUrl: string
  /** Session key address to revoke. */
  address: Address
  network: Network
  /** Analytics tags; leave out for an untagged link. */
  tags?: LinkTags | undefined
}

/**
 * Build the Filecoin Pay console link that asks the wallet owner to revoke a
 * session key on chain.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/authorizeParam.ts
 */
export function buildRevokeUrl(options: RevokeUrlOptions): string {
  const url = new URL(SESSION_KEYS_PATH, options.consoleUrl)
  url.searchParams.set('revoke', options.address.toLowerCase())
  url.searchParams.set('network', options.network)
  return tagged(url, options.tags, 'revoke')
}

/** Options for {@link buildConsoleUrl}. */
export type ConsoleUrlOptions = {
  consoleUrl: string
  /** Analytics tags; leave out for an untagged link. */
  tags?: LinkTags | undefined
}

/**
 * Build the Filecoin Pay console home link, where the wallet owner manages
 * funds, services, and approvals. filecoin-pin's `dashboard` opens the same
 * page but tags it `utm_term=dashboard`.
 *
 * @see https://github.com/filecoin-project/filecoin-pin/blob/master/src/core/session/console-url.ts
 */
export function buildConsoleUrl(options: ConsoleUrlOptions): string {
  const url = new URL(CONSOLE_PATH, options.consoleUrl)
  return tagged(url, options.tags, 'console')
}

/** Options for {@link buildFundingUrl}. */
export type FundingUrlOptions = {
  consoleUrl: string
  network: Network
  /** USDFC base units to deposit; omit or pass 0 to ask only for the approval. */
  deposit?: bigint
  /**
   * USDFC base units the payer needs available once funded, so the console
   * checks the same target as the CLI. Sent only with a deposit.
   */
  balance?: bigint
  /** Analytics tags; leave out for an untagged link. */
  tags?: LinkTags | undefined
}

/**
 * Build the Filecoin Pay console setup link that asks for the unlimited Warm
 * Storage approval and, when `deposit` is positive, a USDFC deposit. When the
 * wallet holds the USDFC, the console approves and deposits in one
 * transaction. Without a deposit the link asks only for the approval.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 */
export function buildFundingUrl(options: FundingUrlOptions): string {
  const url = setupUrl(options.consoleUrl, options.network)
  if (options.deposit != null && options.deposit > 0n) {
    url.searchParams.set('deposit', formatUsdfc(options.deposit))
    if (options.balance != null && options.balance > 0n) {
      url.searchParams.set('balance', formatUsdfc(options.balance))
    }
  }
  return tagged(url, options.tags, 'fund')
}

/**
 * The available USDFC an account reaches after depositing `depositNeeded`,
 * sent as the setup link's `balance`. A deposit settles debt first, so the
 * debt comes off the target.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/master/packages/synapse-core/src/pay/get-account-summary.ts
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 */
export function targetBalance(account: {
  availableFunds: bigint
  debt: bigint
  depositNeeded: bigint
}): bigint {
  const target = account.availableFunds + account.depositNeeded - account.debt
  return target > 0n ? target : 0n
}

/**
 * Build the Filecoin Pay funding link for an app and account state, computing
 * the post-deposit target balance automatically.
 */
export function fundingUrlFor(
  app: {
    consoleUrl: string
    network: Network
    linkTags?: LinkTags | undefined
  },
  account: { availableFunds: bigint; debt: bigint },
  depositNeeded: bigint
): string {
  return buildFundingUrl({
    consoleUrl: app.consoleUrl,
    network: app.network,
    tags: app.linkTags,
    deposit: depositNeeded,
    balance: targetBalance({ ...account, depositNeeded }),
  })
}

/** Per-scope state of a session key read from the registry. */
export type ScopeGrants = {
  granted: ScopeId[]
  missing: ScopeId[]
  /** Earliest expiry among granted scopes, in Unix seconds. */
  expiresAt?: bigint
}

/**
 * Split requested scopes into live and missing using on-chain expiries.
 * `now` is in Unix seconds.
 */
export function classifyScopes(
  scopes: readonly ScopeId[],
  expirations: Partial<Expirations>,
  now = BigInt(Math.floor(Date.now() / 1000))
): ScopeGrants {
  const granted: ScopeId[] = []
  const missing: ScopeId[] = []
  let expiresAt: bigint | undefined
  for (const scope of scopes) {
    const expiry = expirations[FwssPermissions[scope]] ?? 0n
    if (expiry > now) {
      granted.push(scope)
      if (expiresAt === undefined || expiry < expiresAt) expiresAt = expiry
    } else {
      missing.push(scope)
    }
  }
  return expiresAt === undefined
    ? { granted, missing }
    : { granted, missing, expiresAt }
}

/** Options for {@link readScopes}. */
export type ReadScopesOptions = {
  client: ChainClient
  root: Address
  signer: Address
  scopes: readonly ScopeId[]
}

/**
 * Read the expiry of every scope for a session key in one call, for a caller
 * that classifies several scope lists with {@link classifyScopes}.
 */
export async function readExpirations(
  options: Omit<ReadScopesOptions, 'scopes'>
): Promise<Partial<Expirations>> {
  return await getExpirations(options.client, {
    address: options.root,
    sessionKeyAddress: options.signer,
    permissions: toPermissions(SCOPE_IDS),
  })
}

/** Read the requested scopes' expiries for a session key. */
export async function readScopes(
  options: ReadScopesOptions
): Promise<ScopeGrants> {
  const expirations = await getExpirations(options.client, {
    address: options.root,
    sessionKeyAddress: options.signer,
    permissions: toPermissions(options.scopes),
  })
  return classifyScopes(options.scopes, expirations)
}

/** Result of one {@link checkAuthorization} pass. */
export type AuthorizationState =
  | { status: 'pending' }
  | ({
      status: 'granted' | 'partial' | 'none'
      root: Address
      /** Full on-chain scope expirations read during this check. */
      expirations?: Partial<Expirations>
    } & ScopeGrants)

/** Options for {@link checkAuthorization}. */
export type CheckAuthorizationOptions = {
  client: ChainClient
  signer: Address
  scopes: readonly ScopeId[]
  fromBlock: bigint
}

/**
 * Check once whether the owner has acted on a pending session key: find the
 * wallet that most recently authorized it, then read the requested scopes.
 */
export async function checkAuthorization(
  options: CheckAuthorizationOptions
): Promise<AuthorizationState> {
  // synapse-core lists the wallets that authorized the key, most recent
  // first, scanning the registry's events in windows under Glif's
  // 360-block limit.
  const [latest] = await findAuthorizers(options.client, {
    signer: options.signer,
    fromBlock: options.fromBlock,
  })
  if (!latest) return { status: 'pending' }
  const root = latest.identity
  const expirations = await readExpirations({
    client: options.client,
    root,
    signer: options.signer,
  })
  const grants = classifyScopes(options.scopes, expirations)
  const status =
    grants.missing.length === 0
      ? 'granted'
      : grants.granted.length > 0
        ? 'partial'
        : 'none'
  return { status, root, expirations, ...grants }
}

/** Options for {@link waitForAuthorization}. */
export type WaitForAuthorizationOptions = CheckAuthorizationOptions & {
  /** Known owner wallet when re-authorizing an already-approved key. */
  root?: Address | undefined
  /**
   * Baseline on-chain expirations before an in-place update (`--days` or
   * `--name`). When set, waiting completes only once all `scopes` are live and
   * at least one scope's expiry differs from this baseline.
   */
  afterExpirations?: Partial<Expirations> | undefined
  timeoutMs: number
  /** Stops waiting; a client bound to it also cancels the pending check. */
  signal?: AbortSignal
}

/** Milliseconds between authorization checks. */
const POLL_INTERVAL = 3000

/**
 * Poll until the owner authorizes the session key or `timeoutMs` passes. When
 * `root` is set, polls on-chain expiries directly without log scanning (and
 * waits for an expiry change when `afterExpirations` is set). RPC errors are
 * retried. Rejects with the signal's reason when `signal` aborts.
 */
export async function waitForAuthorization(
  options: WaitForAuthorizationOptions
): Promise<AuthorizationState> {
  const started = Date.now()
  for (;;) {
    try {
      let state: AuthorizationState
      if (options.root) {
        const expirations = await readExpirations({
          client: options.client,
          root: options.root,
          signer: options.signer,
        })
        const grants = classifyScopes(options.scopes, expirations)
        const changed =
          !options.afterExpirations ||
          options.scopes.some(
            (scope) =>
              expirations[FwssPermissions[scope]] !==
              options.afterExpirations?.[FwssPermissions[scope]]
          )
        state =
          grants.missing.length === 0 && changed
            ? { status: 'granted', root: options.root, expirations, ...grants }
            : { status: 'pending' }
      } else {
        state = await checkAuthorization(options)
      }
      if (state.status !== 'pending') return state
    } catch (error) {
      if (options.signal?.aborted) throw error
    }
    if (Date.now() - started + POLL_INTERVAL > options.timeoutMs) {
      return { status: 'pending' }
    }
    await sleep(POLL_INTERVAL, undefined, { signal: options.signal })
  }
}
