import type { DatabaseSync } from 'node:sqlite'

/** The chain and payer that local records belong to. */
export type AccountScope = { chainId: string; payer: string }

/** One on-chain storage occurrence of a resource. IDs are decimal strings. */
export type Copy = {
  providerId: string
  dataSetId: string
  pieceId: string
  /** Provider retrieval endpoint, cached from the registry at upload time. */
  serviceURL: string
}

/** Lifecycle state of a managed resource. */
export type ResourceStatus = 'active' | 'removal_pending'

/**
 * A file or folder managed by this CLI. A file stores original bytes; a
 * folder stores a UnixFS CAR and adds an IPFS root CID. An encrypted upload
 * (`put --encrypt`) stores the CAR of its `encrypted.fee`: its `name` is
 * `--name` or `encrypted.fee`, its `rootCid` the encrypted root CID, and it
 * has no `url`, because a browser would show only ciphertext. Its `kind` is
 * the kind of what was encrypted.
 *
 * @see ../../../../docs/filecoin/architecture.md#local-state
 */
export type Resource = {
  ref: string
  kind: 'file' | 'folder'
  name: string
  chainId: string
  payer: string
  pieceCid: string
  rootCid?: string
  size: number
  copies: Copy[]
  url?: string
  /** Set for an upload encrypted by `put --encrypt`. */
  encrypted?: boolean
  /** The group an encrypted upload is written under; absent for the root. */
  group?: string
  status: ResourceStatus
  createdAt: string
}

/** Row shape of the `resources` table. */
type ResourceRow = {
  ref: string
  kind: 'file' | 'folder'
  name: string
  chain_id: string
  payer: string
  piece_cid: string
  root_cid: string | null
  size: number
  copies: string
  url: string | null
  encrypted: number
  encryption_group: string | null
  status: ResourceStatus
  created_at: string
}

/** Convert a database row to a {@link Resource}. */
function fromRow(row: ResourceRow): Resource {
  return {
    ref: row.ref,
    kind: row.kind,
    name: row.name,
    chainId: row.chain_id,
    payer: row.payer,
    pieceCid: row.piece_cid,
    ...(row.root_cid ? { rootCid: row.root_cid } : {}),
    size: row.size,
    copies: JSON.parse(row.copies) as Copy[],
    ...(row.url ? { url: row.url } : {}),
    ...(row.encrypted ? { encrypted: true } : {}),
    ...(row.encryption_group == null ? {} : { group: row.encryption_group }),
    status: row.status,
    createdAt: row.created_at,
  }
}

/** Insert or replace a resource. */
export function saveResource(db: DatabaseSync, resource: Resource): void {
  db.prepare(
    `INSERT OR REPLACE INTO resources
      (ref, kind, name, chain_id, payer, piece_cid, root_cid, size, copies, url,
       encrypted, encryption_group, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    resource.ref,
    resource.kind,
    resource.name,
    resource.chainId,
    resource.payer,
    resource.pieceCid,
    resource.rootCid ?? null,
    resource.size,
    JSON.stringify(resource.copies),
    resource.url ?? null,
    resource.encrypted ? 1 : 0,
    resource.group ?? null,
    resource.status,
    resource.createdAt
  )
}

/** Get a resource by reference, only within `scope` when given. */
export function getResource(
  db: DatabaseSync,
  ref: string,
  scope?: AccountScope
): Resource | undefined {
  const row = (
    scope
      ? db
          .prepare(
            'SELECT * FROM resources WHERE ref = ? AND chain_id = ? AND payer = ?'
          )
          .get(ref, scope.chainId, scope.payer)
      : db.prepare('SELECT * FROM resources WHERE ref = ?').get(ref)
  ) as ResourceRow | undefined
  return row ? fromRow(row) : undefined
}

/** Find resources in an account scope whose PieceCID or root CID matches. */
export function findResourcesByCid(
  db: DatabaseSync,
  scope: AccountScope,
  cid: string
): Resource[] {
  const rows = db
    .prepare(
      `SELECT * FROM resources
       WHERE chain_id = ? AND payer = ? AND (piece_cid = ? OR root_cid = ?)
       ORDER BY created_at DESC`
    )
    .all(scope.chainId, scope.payer, cid, cid) as ResourceRow[]
  return rows.map(fromRow)
}

/** Row shape for resource-copy queries against `json_each(resources.copies)`. */
type ResourceCopyRow = {
  ref: string
  encrypted: number
  data_set_id: string
  piece_id: string
}

/** Query resources in `scope` that hold a copy in any of `dataSetIds`. */
function queryResourceCopies(
  db: DatabaseSync,
  scope: AccountScope,
  dataSetIds: string[]
): ResourceCopyRow[] {
  if (dataSetIds.length === 0) return []
  return db
    .prepare(
      `SELECT r.ref AS ref, r.encrypted AS encrypted,
         json_extract(c.value, '$.dataSetId') AS data_set_id,
         json_extract(c.value, '$.pieceId') AS piece_id
       FROM resources r, json_each(r.copies) c
       WHERE r.chain_id = ? AND r.payer = ?
         AND json_extract(c.value, '$.dataSetId')
           IN (SELECT value FROM json_each(?))`
    )
    .all(
      scope.chainId,
      scope.payer,
      JSON.stringify([...new Set(dataSetIds)])
    ) as ResourceCopyRow[]
}

/**
 * Refs of the resources in an account scope with a copy in `dataSetId`,
 * keyed by that copy's piece ID.
 */
export function resourceRefsByPiece(
  db: DatabaseSync,
  scope: AccountScope,
  dataSetId: string
): Map<string, string> {
  return new Map(
    queryResourceCopies(db, scope, [dataSetId]).map((row) => [
      row.piece_id,
      row.ref,
    ])
  )
}

/**
 * Refs of the resources in an account scope with a copy in any of
 * `dataSetIds`, and whether each is encrypted, keyed by that copy's
 * `<dataSetId>/<pieceId>`.
 */
export function resourceRefsByCopy(
  db: DatabaseSync,
  scope: AccountScope,
  dataSetIds: string[]
): Map<string, { ref: string; encrypted: boolean }> {
  return new Map(
    queryResourceCopies(db, scope, dataSetIds).map((row) => [
      `${row.data_set_id}/${row.piece_id}`,
      { ref: row.ref, encrypted: row.encrypted === 1 },
    ])
  )
}
