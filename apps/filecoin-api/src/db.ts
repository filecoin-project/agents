import postgres from 'postgres'
import {
  type Bindings,
  NETWORKS,
  type Network,
  type NetworkName,
} from './networks.ts'
import { ident, raw, render, type Sql, sql } from './sql.ts'
import { activeSpan, setAttributes, withSpan } from './tracing.ts'

/** A database row keyed by column name. */
export type Row = Record<string, unknown>

/** Minimal read-only query interface used by the query layer. */
export interface Db {
  /**
   * Run a SQL fragment and return its rows, typed by the caller. `bigint` and
   * `numeric` columns arrive as strings, `jsonb` and `boolean` parsed.
   */
  query<T extends object = Row>(query: Sql): Promise<T[]>
  /** Release the underlying connection. */
  close(): Promise<void>
}

/** Creates a {@link Db} from a Hyperdrive binding. */
export type DbFactory = (hyperdrive: Hyperdrive) => Db

/**
 * postgres.js options extended with `no_subscribe`, which skips creating the
 * second logical-replication client used by `sql.subscribe()`.
 *
 * @see https://github.com/porsager/postgres
 */
type PostgresOptions = postgres.Options<Record<string, never>> & {
  no_subscribe?: boolean
}

/** Error codes indicating the connection dropped before a reply arrived. */
const CONNECTION_LOST_CODES = new Set([
  'CONNECTION_CLOSED',
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
])

/**
 * Additional error codes indicating the database could not accept a connection,
 * beyond dropped connections in {@link CONNECTION_LOST_CODES}.
 */
const DATABASE_UNAVAILABLE_CODES = new Set([
  'CONNECT_TIMEOUT',
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '53300', // too_many_connections
])

/**
 * Whether `error` is a dropped database or Hyperdrive connection that is safe
 * to retry once on a fresh connection for read-only queries.
 */
export function isConnectionLost(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (typeof code === 'string' && CONNECTION_LOST_CODES.has(code)) return true
  return (
    typeof message === 'string' &&
    message.includes('Connection to the origin database was lost')
  )
}

/**
 * Hyperdrive error messages indicating the pool or origin database cannot
 * accept connections. Hyperdrive reports these with SQLSTATE `58000`, which
 * also covers unrelated wire errors, so we match the documented messages.
 *
 * @see https://developers.cloudflare.com/hyperdrive/observability/troubleshooting/
 */
const DATABASE_UNAVAILABLE_MESSAGES = [
  'Failed to acquire a connection from the pool',
  'Server connection attempt failed',
]

/**
 * Whether `error` is a transient database or Hyperdrive availability failure
 * that should map to HTTP 503 once retries are exhausted.
 *
 * @see https://www.postgresql.org/docs/current/errcodes-appendix.html
 * @see https://developers.cloudflare.com/hyperdrive/observability/troubleshooting/
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (isConnectionLost(error)) return true
  if (!error || typeof error !== 'object') return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (typeof code === 'string' && DATABASE_UNAVAILABLE_CODES.has(code)) {
    return true
  }
  return (
    typeof message === 'string' &&
    DATABASE_UNAVAILABLE_MESSAGES.some((pattern) => message.includes(pattern))
  )
}

/**
 * Create a postgres.js backed {@link Db} for a Hyperdrive connection string.
 *
 * Configures one short-lived connection per request (`max: 1`) without
 * replication subscriptions or connection lifetime timers, since Hyperdrive
 * manages the upstream pool. `numeric` and `int8` values stay strings so
 * uint256 amounts keep full precision.
 *
 * @see https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/postgres-js/
 */
export function createPostgresDb(connectionString: string): Db {
  const options: PostgresOptions = {
    max: 1,
    fetch_types: false,
    prepare: true,
    connect_timeout: 5,
    query_timeout: 10,
    // Already the postgres.js default; stated explicitly alongside max_lifetime.
    idle_timeout: null,
    max_lifetime: null,
    no_subscribe: true,
  }
  const sql = postgres(connectionString, options)
  return {
    async query<T extends object = Row>(query: Sql) {
      const { text, params } = render(query)
      const rows = await sql.unsafe(
        text,
        params as postgres.ParameterOrJSON<never>[],
        {
          prepare: true,
        }
      )
      return rows as unknown as T[]
    },
    close: () => sql.end({ timeout: 5 }),
  }
}

/** Default {@link DbFactory} that connects through Hyperdrive. */
export const hyperdriveDb: DbFactory = (hyperdrive) =>
  createPostgresDb(hyperdrive.connectionString)

/** Running totals for database work done while serving one request. */
export interface DbStats {
  queries: number
  ms: number
}

/**
 * Wrap a {@link Db} so every query adds to `stats` and runs in a `db.query`
 * trace span. Workers tracing only records a `hyperdrive_connect` span for
 * opening the connection, so without these spans query time is invisible in
 * the trace.
 *
 * @see https://developers.cloudflare.com/workers/observability/traces/custom-spans/
 * @see https://opentelemetry.io/docs/specs/semconv/database/database-spans/
 */
export function withStats(
  db: Db,
  stats: DbStats,
  attributes: Record<string, string> = {}
): Db {
  return {
    query<T extends object = Row>(query: Sql) {
      // Queries are parameterized, so the text holds no request values.
      const spanAttributes = {
        'db.system.name': 'postgresql',
        'db.query.text': render(query).text,
        ...attributes,
      }
      return withSpan('db.query', spanAttributes, async (span) => {
        const start = performance.now()
        try {
          const rows = await db.query<T>(query)
          span.setAttribute('db.response.returned_rows', rows.length)
          return rows
        } finally {
          stats.queries++
          stats.ms += performance.now() - start
        }
      })
    },
    close: () => db.close(),
  }
}

/** Schema-qualified indexer table of a network, such as `"ozone".rails`. */
export function table(network: Network, name: string): Sql {
  return sql`${ident(network.schema)}.${raw(name)}`
}

/** A network with a lazily opened database client. */
export interface NetworkDb {
  network: Network
  /** Client that records query time in the request's {@link DbStats}. */
  db: Db
  /** Whether a query has opened the underlying database client. */
  readonly isOpen: boolean
  /** Release the connection if opened; call once the request is done. */
  close: () => Promise<void>
}

/**
 * Open a lazy database client for a network. The underlying client is created
 * on the first query and {@link NetworkDb.close} is a no-op when no query ran.
 * Read-only queries that fail with a dropped connection ({@link isConnectionLost})
 * are retried once on a fresh client. Returns `undefined` when the network's
 * Hyperdrive binding is not configured, so callers decide whether that is an
 * error or a status.
 */
export function openNetworkDb(
  env: Bindings,
  name: NetworkName,
  dbFactory: DbFactory,
  stats: DbStats
): NetworkDb | undefined {
  const network = NETWORKS[name]
  const hyperdrive = env[network.binding]
  if (!hyperdrive) return undefined
  let client: Db | undefined
  let closed = false
  const lazy: Db = {
    async query<T extends object = Row>(query: Sql) {
      client ??= dbFactory(hyperdrive)
      const current = client
      try {
        return await current.query<T>(query)
      } catch (error) {
        if (closed || !isConnectionLost(error)) throw error
        let replacement = client
        let closeCurrent: Promise<void> | undefined
        if (replacement === current) {
          replacement = dbFactory(hyperdrive)
          client = replacement
          closeCurrent = current.close().catch(() => undefined)
        }
        await closeCurrent
        if (closed || !replacement) throw error
        setAttributes(activeSpan(), { 'filecoin.db.retry': true })
        return await replacement.query<T>(query)
      }
    },
    close: () => {
      closed = true
      const open = client
      client = undefined
      return open ? open.close() : Promise.resolve()
    },
  }
  return {
    network,
    db: withStats(lazy, stats, { 'filecoin.network': name }),
    get isOpen() {
      return client !== undefined
    },
    close: () => lazy.close(),
  }
}
