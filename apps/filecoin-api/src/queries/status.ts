import { type Db, table } from '../db.ts'
import type { Network } from '../networks.ts'
import type { Status } from '../schemas/resources.ts'
import { sql } from '../sql.ts'

/** A `_ponder_checkpoint` row. */
interface CheckpointRow {
  chain_name: string
  chain_id: string
  latest_checkpoint: string
  safe_checkpoint: string
  finalized_checkpoint: string
}

/** Block position decoded from a Ponder checkpoint. */
export interface Checkpoint {
  /** Block number as a decimal string. */
  blockNumber: string
  /** Block time as an ISO 8601 string. */
  timestamp: string
}

/**
 * Decode a Ponder checkpoint string: a 10-digit block timestamp, a 16-digit
 * chain id, then a 16-digit block number, followed by in-block position.
 *
 * @see https://github.com/ponder-sh/ponder/blob/main/packages/core/src/utils/checkpoint.ts
 */
export function parseCheckpoint(value: unknown): Checkpoint | null {
  if (typeof value !== 'string' || value.length < 42) return null
  const timestamp = value.slice(0, 10)
  const blockNumber = value.slice(26, 42)
  if (!/^\d+$/.test(timestamp) || !/^\d+$/.test(blockNumber)) return null
  return {
    blockNumber: BigInt(blockNumber).toString(),
    timestamp: new Date(Number(timestamp) * 1000).toISOString(),
  }
}

/** Indexer progress of a network. */
export async function getStatus(db: Db, network: Network): Promise<Status> {
  const rows = await db.query<CheckpointRow>(
    sql`select chain_name, chain_id, latest_checkpoint, safe_checkpoint,
       finalized_checkpoint
     from ${table(network, '_ponder_checkpoint')}`
  )
  return {
    network: network.name,
    chainId: network.chainId,
    indexers: rows.map((r) => ({
      schema: network.schema,
      chainName: r.chain_name,
      chainId: Number(r.chain_id),
      latest: parseCheckpoint(r.latest_checkpoint),
      safe: parseCheckpoint(r.safe_checkpoint),
      finalized: parseCheckpoint(r.finalized_checkpoint),
    })),
  }
}
