import { type Db, table } from '../db.ts'
import { notFound } from '../errors.ts'
import type { Network } from '../networks.ts'
import { decodeCursor, type Page, toPage } from '../pagination.ts'
import type { DataSet } from '../schemas/resources.ts'
import { raw, sql, where } from '../sql.ts'
import { addr } from './map.ts'

/**
 * Filters for {@link listDataSets}, named like the API query parameters so
 * REST and MCP input passes through unchanged.
 */
export interface ListDataSetsParams {
  payer?: string
  providerId?: string
  deleted?: boolean
  withCdn?: boolean
  limit: number
  cursor?: string
}

/** A `data_sets` row. */
interface DataSetRow {
  data_set_id: string
  provider_id: string
  payer: string
  source: string | null
  metadata: Record<string, unknown> | null
  with_cdn: boolean
  with_ipfs_indexing: boolean
  pdp_end_epoch: string | null
  pdp_rail_id: string
  cache_miss_rail_id: string | null
  cdn_rail_id: string | null
  deleted: boolean
  created_at_block: string
  updated_at_block: string
}

const COLUMNS =
  raw(`data_set_id, provider_id, payer, source, metadata, with_cdn,
  with_ipfs_indexing, pdp_end_epoch, pdp_rail_id, cache_miss_rail_id,
  cdn_rail_id, deleted, created_at_block, updated_at_block`)

/** Map a `data_sets` row to the API shape. */
function mapDataSet(row: DataSetRow): DataSet {
  return {
    dataSetId: row.data_set_id,
    providerId: row.provider_id,
    payer: addr(row.payer),
    source: row.source || null,
    metadata: row.metadata,
    withCdn: row.with_cdn,
    withIpfsIndexing: row.with_ipfs_indexing,
    pdpEndEpoch: row.pdp_end_epoch,
    pdpRailId: row.pdp_rail_id,
    cacheMissRailId: row.cache_miss_rail_id,
    cdnRailId: row.cdn_rail_id,
    deleted: row.deleted,
    createdAtBlock: row.created_at_block,
    updatedAtBlock: row.updated_at_block,
  }
}

/** List data sets, newest id first. `payer` matches the paying client. */
export async function listDataSets(
  db: Db,
  network: Network,
  params: ListDataSetsParams
): Promise<Page<DataSet>> {
  const [id] = params.cursor ? decodeCursor(params.cursor, ['int8']) : []
  const rows = await db.query<DataSetRow>(
    sql`select ${COLUMNS} from ${table(network, 'data_sets')} ${where([
      params.payer !== undefined && sql`payer = ${params.payer}`,
      params.providerId !== undefined &&
        sql`provider_id = ${params.providerId}::bigint`,
      params.deleted !== undefined && sql`deleted = ${params.deleted}`,
      params.withCdn !== undefined && sql`with_cdn = ${params.withCdn}`,
      id !== undefined && sql`data_set_id < ${id}::bigint`,
    ])}
     order by data_set_id desc limit ${params.limit + 1}`
  )
  return toPage(rows, params.limit, mapDataSet, (r) => [r.data_set_id])
}

/** Get one data set by id; throws 404 when it does not exist. */
export async function getDataSet(
  db: Db,
  network: Network,
  dataSetId: string
): Promise<DataSet> {
  const rows = await db.query<DataSetRow>(
    sql`select ${COLUMNS} from ${table(network, 'data_sets')}
     where data_set_id = ${dataSetId}::bigint`
  )
  if (!rows[0]) throw notFound('Data set', dataSetId)
  return mapDataSet(rows[0])
}
