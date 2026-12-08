import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  calibration,
  type FilecoinChain,
  mainnet,
} from '@filoz/synapse-core/chains'
import { getTransport } from '@filoz/synapse-core/client'
import { type Client, createPublicClient, http, type Transport } from 'viem'
import type { LinkTags } from './auth/login.ts'
import { type Config, type Network, resolveNetwork } from './config.ts'
import {
  DEFAULT_API_URL,
  DEFAULT_CONSOLE_URL,
  type GlobalSettings,
} from './globals.ts'
import { openDatabase } from './state/db.ts'

/**
 * Shared per-invocation context: resolved network, chain client, config, and
 * lazily opened local state.
 */
export type App = {
  network: Network
  chain: FilecoinChain
  config: Config
  /**
   * Session key, owner, and group key Grants given as input
   * (`FILECOIN_SESSION_KEY`, `--root-address` / `FILECOIN_ROOT_ADDRESS`,
   * `--grant` / `FILECOIN_GRANT`).
   */
  credentials: {
    sessionKey?: string
    rootAddress?: string
    grant?: readonly string[]
  }
  /** Filecoin Pay console origin for session-key approval and funding links. */
  consoleUrl: string
  /** Analytics tags for console links; `undefined` when the user opted out. */
  linkTags: LinkTags | undefined
  /** filecoin-api origin for retrieval links and data set reads. */
  apiUrl: string
  /** `FILECOIN_RPC_URL`, which replaces the chain's fallback transport. */
  rpcUrl: string | undefined
  /** The CLI's folder (`ctx.dir()`), which holds the state database and staged input. */
  dir: string
  /** Aborted on SIGINT, SIGTERM, or SIGHUP; cancels chain and provider calls. */
  signal: AbortSignal | undefined
  /** RPC transport for the resolved chain. */
  transport: Transport
  /** Read-only chain client, scoped to `signal` when present. */
  client: Client<Transport, FilecoinChain>
  /** Open the state database on first use. */
  db: () => DatabaseSync
  /** Staging directory for an operation's prepared input. */
  stagingDir: (operationId: string) => string
}

/**
 * Options for {@link createApp}: the opened config store, the CLI's folder,
 * the shared account input of a command, and the CLI's globals. Omitted
 * globals take their defaults.
 */
export type CreateAppOptions = Partial<GlobalSettings> & {
  /** The `config.json` store, from `store.get(ctx)`. */
  config: Config
  /** The CLI's folder, from `ctx.dir()`. */
  dir: string
  /** `--network` or `FILECOIN_NETWORK`; falls back to the config file. */
  network?: Network | undefined
  /** `FILECOIN_SESSION_KEY`, for CI without `filecoin login`. */
  sessionKey?: string | undefined
  /** `FILECOIN_ROOT_ADDRESS`, the wallet that authorized `sessionKey`. */
  rootAddress?: string | undefined
  /** `--grant` or `FILECOIN_GRANT`, one or comma-separated group key Grants (`fgr1_…`). */
  grant?: readonly string[] | undefined
  /** The handler's signal; cancels in-flight RPC requests and prevents new ones. */
  signal?: AbortSignal
  /** Analytics tags for console links; leave out for untagged links. */
  linkTags?: LinkTags | undefined
}

/**
 * Build the invocation context from a command's account input. Handlers call
 * this directly; clipact has no middleware. `rpcUrl` replaces the chain's
 * default fallback transport.
 */
export function createApp(options: CreateAppOptions): App {
  const { config, dir } = options
  const network = resolveNetwork(options.network, config)
  const chain = network === 'mainnet' ? mainnet : calibration
  const transport = options.rpcUrl ? http(options.rpcUrl) : getTransport(chain)
  const baseClient = createPublicClient({ chain, transport })
  // Scopes in-flight RPC requests and retries to `signal` while keeping the
  // transport's own request timeout.
  const client = options.signal
    ? baseClient.scope({ signal: options.signal })
    : baseClient
  let db: DatabaseSync | undefined
  return {
    network,
    chain,
    config,
    credentials: {
      sessionKey: options.sessionKey,
      rootAddress: options.rootAddress,
      ...(options.grant == null ? {} : { grant: options.grant }),
    },
    consoleUrl: options.consoleUrl ?? DEFAULT_CONSOLE_URL,
    linkTags: options.linkTags,
    apiUrl: options.apiUrl ?? DEFAULT_API_URL,
    rpcUrl: options.rpcUrl,
    dir,
    signal: options.signal,
    transport,
    client,
    db: () => {
      db ??= openDatabase(dir)
      return db
    },
    stagingDir: (operationId) => join(dir, 'staging', operationId),
  }
}
