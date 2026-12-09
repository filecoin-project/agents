import { fromSecp256k1 } from '@filoz/synapse-core/session-key'
import { CliError, type Next } from 'clipact'
import { type Address, getAddress, type Hex, isAddress } from 'viem'
import type { App } from '../app.ts'
import type { StoredSession } from '../config.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import type { Network } from '../network.ts'
import {
  buildAuthorizeUrl,
  classifyScopes,
  readExpirations,
  readScopes,
} from './login.ts'
import { SCOPE_IDS } from './scope-ids.ts'
import { DEFAULT_SCOPES, isScopeId, type ScopeId } from './scopes.ts'

/** A session key ready to sign, bound to its root wallet. */
export type SessionKey = ReturnType<typeof fromSecp256k1>

/** Credentials resolved from command input or the config file. */
export type SessionCredentials = {
  privateKey: Hex
  rootAddress: Address
  source: 'env' | 'config'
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
    scopes:
      session.grantRequest && !scopes.includes('addPieces')
        ? [...scopes, 'addPieces']
        : scopes,
    network: app.network,
    name: session.name,
    days: session.days,
    grant: session.grantRequest,
    tags: app.linkTags,
  })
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
  return node.startsWith('group:')
    ? `--group ${shellQuote(node.slice('group:'.length))}`
    : '--encrypt'
}

/**
 * The `filecoin grants import` command that imports a Grant the user copied,
 * with a placeholder the agent replaces with the Grant text.
 */
export function grantImportCommand(network: Network): string {
  return `filecoin grants import --network ${network} <fgr1_…>`
}

/**
 * Resolve credentials: `FILECOIN_SESSION_KEY` with `FILECOIN_ROOT_ADDRESS` (command
 * input), then the session saved by `filecoin login` for the network. Returns
 * `undefined` when neither is available; throws `login_pending` when a login
 * still waits for approval.
 */
export function resolveCredentials(app: App): SessionCredentials | undefined {
  const { sessionKey, rootAddress } = app.credentials
  if (sessionKey || rootAddress) {
    // The input schema checks both formats; this checks they come together
    // and that a mixed-case address has a valid checksum.
    if (!sessionKey) {
      throw invalidInput(
        'FILECOIN_SESSION_KEY must be a 32-byte hex private key.',
        'sessionKey'
      )
    }
    if (!(rootAddress && isAddress(rootAddress))) {
      throw invalidInput(
        'FILECOIN_ROOT_ADDRESS must be the wallet that authorized FILECOIN_SESSION_KEY.',
        'rootAddress'
      )
    }
    return {
      privateKey: sessionKey as Hex,
      rootAddress: getAddress(rootAddress),
      source: 'env',
    }
  }
  const session = app.config.get(`sessions.${app.network}`)
  if (!session) return undefined
  if (!session.rootAddress) {
    throw loginPending(app.network, authorizeUrl(app, session), {
      grant: session.grantRequest != null,
    })
  }
  return {
    privateKey: session.privateKey as Hex,
    rootAddress: getAddress(session.rootAddress),
    source: 'config',
  }
}

/** Options for {@link loginPending}. */
export type LoginPendingOptions = {
  /** The login also asked the console for a group key Grant. */
  grant?: boolean | undefined
  /** Extra agent step to run after `filecoin login --check` confirms the key. */
  afterCheck?: Next | undefined
}

/**
 * Error returned while the wallet owner has not approved the session key.
 * When the login also asked for a Grant, the agent confirms the approval with
 * `filecoin login --check` and then imports the Grant with
 * `filecoin grants import`.
 */
export function loginPending(
  network: Network,
  url: string,
  options: LoginPendingOptions = {}
): CliError {
  if (options.grant) {
    return new CliError({
      code: ErrorCodes.loginPending,
      message:
        'The session key is waiting for approval and a group key Grant in the Filecoin Pay console.',
      details: { url },
      next: [
        {
          by: 'user',
          description: `Open ${url}, approve with your wallet, and copy the Grant (fgr1_…) the console shows`,
        },
        {
          by: 'agent',
          command: loginCommand({ network, check: true }),
          description: 'Confirm the saved key after the user approves',
        },
        {
          by: 'agent',
          command: grantImportCommand(network),
          description: 'Import the Grant the user copied',
        },
      ],
    })
  }
  return new CliError({
    code: ErrorCodes.loginPending,
    message:
      'The session key is waiting for approval in the Filecoin Pay console.',
    details: { url },
    next: [
      {
        by: 'user',
        description: `Open ${url} and approve the session key with your wallet`,
      },
      {
        by: 'agent',
        command: loginCommand({ network, check: true }),
        description: 'Confirm the saved key after the user approves',
      },
      ...(options.afterCheck ? [options.afterCheck] : []),
    ],
  })
}

/** Options for {@link loginCommand}. */
export type LoginCommandOptions = {
  /** Network of the failed command, passed as `--network`. */
  network: Network
  /** Add `--check`. */
  check?: boolean
  /** Add `--fresh`. */
  fresh?: boolean
  /** Scopes to pass as repeated `--scopes` flags. */
  scopes?: readonly ScopeId[] | undefined
  /** The Grant node to ask for, as `--encrypt` or `--group`. */
  node?: string | undefined
}

/**
 * Build a `filecoin login` command line for a `next` step. The network is
 * always spelled out, so the step acts on the key of the command that failed
 * even when it came from `--network`. Scopes are spelled out because
 * `filecoin login` keeps the saved key's scopes when `--scopes` is left out.
 */
export function loginCommand(options: LoginCommandOptions): string {
  const parts = [`filecoin login --network ${options.network}`]
  if (options.check) parts.push('--check')
  if (options.fresh) parts.push('--fresh')
  for (const scope of options.scopes ?? []) parts.push(`--scopes ${scope}`)
  if (options.node !== undefined) parts.push(grantFlag(options.node))
  return parts.join(' ')
}

/**
 * `next` steps for a command the agent runs only after the user agrees: a
 * `by: 'user'` step that names the decision, then the command `by: 'agent'`.
 * clipact's contract makes every `by: 'user'` step stop the agent, so a
 * command on that step would read as one the user must run.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#errors-next-steps-and-retries
 */
export function afterUserAgrees(decision: string, command: string): Next[] {
  return [
    { by: 'user', description: decision },
    { by: 'agent', command, description: 'Run after the user agrees' },
  ]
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

/**
 * Error returned when no credentials are available. The agent runs
 * `filecoin login` itself: it only saves a new key on this machine and returns
 * `login_pending`, whose `by: 'user'` step carries the approval link.
 */
export function notLoggedIn(network: Network): CliError {
  return new CliError({
    code: ErrorCodes.authRequired,
    message: 'No session key for this network.',
    next: [
      {
        by: 'agent',
        command: loginCommand({ network }),
        description:
          'Start a login, then relay the approval link it returns to the user',
      },
    ],
  })
}

/** Build the signing session key from resolved credentials. */
export function openSession(app: App): SessionKey {
  const credentials = resolveCredentials(app)
  if (!credentials) throw notLoggedIn(app.network)
  return sessionKeyFor(app, credentials)
}

/** Build the signing session key for `credentials` on the app's chain. */
function sessionKeyFor(app: App, credentials: SessionCredentials): SessionKey {
  return fromSecp256k1({
    privateKey: credentials.privateKey,
    root: credentials.rootAddress,
    chain: app.chain,
    transport: app.transport as Parameters<
      typeof fromSecp256k1
    >[0]['transport'],
  })
}

/** Read the session key's expiries on chain and list scopes it lacks. */
export async function missingScopes(
  app: App,
  sessionKey: SessionKey,
  scopes: readonly ScopeId[]
): Promise<ScopeId[]> {
  const { missing } = await readScopes({
    client: app.client,
    root: sessionKey.rootAddress,
    signer: sessionKey.address,
    scopes,
  })
  return missing
}

/** Options for {@link scopesMissing}. */
export type ScopesMissingOptions = {
  /** Scopes the command needs and the key lacks. */
  missing: readonly ScopeId[]
  /** Every scope the key still holds on chain, requested or not. */
  held: readonly ScopeId[]
  /**
   * The `filecoin login --fresh` command that replaces the saved key. Left
   * out for a key from `FILECOIN_SESSION_KEY`, which `filecoin login` can't
   * replace.
   */
  command?: string | undefined
}

/**
 * `session_expired` from {@link requireSession}. The agent replaces a saved
 * key that holds no scope. A key that still holds one keeps working for other
 * commands, so the user decides whether to give it up. A key from
 * `FILECOIN_SESSION_KEY` is the user's to renew or replace.
 */
export function scopesMissing(options: ScopesMissingOptions): CliError {
  const { missing, held, command } = options
  const next: Next[] =
    command === undefined
      ? [
          {
            by: 'user',
            description: `Have the wallet owner authorize the key in FILECOIN_SESSION_KEY for ${missing.join(', ')}, or set FILECOIN_SESSION_KEY and FILECOIN_ROOT_ADDRESS to a key that has them`,
          },
        ]
      : replaceSteps(
          held,
          command,
          'Authorize a new session key with the needed scopes'
        )
  return new CliError({
    code: ErrorCodes.sessionExpired,
    message: `The session key is missing or expired for: ${missing.join(', ')}.`,
    details: { missing },
    next,
  })
}

/**
 * Build a session key and check on-chain that it holds `scopes`. The SDK's
 * signing helpers do not check permissions, so this runs before every
 * mutation. Reads all scope expiries in a single RPC call so both missing
 * scopes and held scopes are classified locally.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/master/docs/src/content/docs/developer-guides/session-keys.mdx
 */
export async function requireSession(
  app: App,
  scopes: readonly ScopeId[]
): Promise<SessionKey> {
  const credentials = resolveCredentials(app)
  if (!credentials) throw notLoggedIn(app.network)
  const sessionKey = sessionKeyFor(app, credentials)
  const expirations = await readExpirations({
    client: app.client,
    root: sessionKey.rootAddress,
    signer: sessionKey.address,
  })
  const { missing } = classifyScopes(scopes, expirations)
  if (missing.length > 0) {
    if (credentials.source === 'env') {
      throw scopesMissing({ missing, held: [] })
    }
    // Whether the key still works depends on every scope it holds, not only
    // the ones its saved request names: the owner can change the request.
    const { granted: held } = classifyScopes(SCOPE_IDS, expirations)
    // `filecoin login --fresh` keeps the saved scopes, so name any it lacks.
    const saved = app.config.get(`sessions.${app.network}`)
    const base = saved ? savedScopes(saved) : DEFAULT_SCOPES
    const extra = missing.filter((scope) => !base.includes(scope))
    throw scopesMissing({
      missing,
      held,
      command: loginCommand({
        network: app.network,
        fresh: true,
        scopes: extra.length > 0 ? [...base, ...extra] : undefined,
      }),
    })
  }
  return sessionKey
}
