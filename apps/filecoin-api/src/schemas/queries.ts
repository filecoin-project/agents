import type { z } from '@hono/zod-openapi'
import {
  Address,
  BooleanQuery,
  IpfsRootCidInput,
  PageQuery,
  PieceCidInput,
  UintInput,
} from './common.ts'
import { RailStateSchema } from './resources.ts'

type Bool = typeof BooleanQuery | z.ZodBoolean

/**
 * Filter fields shared by REST query strings and MCP tool input. Factories
 * take the boolean schema: REST passes {@link BooleanQuery}, MCP
 * `z.boolean()`.
 */
export const filters = {
  providers: <B extends Bool>(bool: B) => ({
    address: Address.optional().describe('Worker address (serviceProvider)'),
    payee: Address.optional().describe('Payment recipient address'),
    approved: bool.optional().describe('Approved for Warm Storage'),
    active: bool.optional().describe('Active in the provider registry'),
    endorsed: bool.optional().describe('Endorsed provider'),
  }),
  dataSets: <B extends Bool>(bool: B) => ({
    payer: Address.optional().describe(
      'Client address that pays for the data set'
    ),
    providerId: UintInput.optional().describe('Storage provider id'),
    deleted: bool.optional().describe('Deleted data sets'),
    withCdn: bool.optional().describe('Data sets with CDN enabled'),
  }),
  dataSetPieces: <B extends Bool>(bool: B) => ({
    removed: bool.optional().describe('Removed pieces'),
  }),
  pieces: <B extends Bool>(bool: B) => ({
    payer: Address.optional().describe(
      'Client address that pays for the data set'
    ),
    pieceCid: PieceCidInput.optional().describe('PieceCID v2'),
    rootCid: IpfsRootCidInput.optional().describe(
      'IPFS root CID in the ipfsRootCID piece metadata, any CID version or base'
    ),
    providerId: UintInput.optional().describe('Storage provider id'),
    removed: bool.optional().describe('Removed pieces'),
  }),
  rails: {
    payer: Address.optional().describe('Payer address'),
    payee: Address.optional().describe('Payee address'),
    operator: Address.optional().describe('Operator contract address'),
    token: Address.optional().describe('Payment token address'),
    state: RailStateSchema.optional(),
  },
  sessionKeys: <B extends Bool>(bool: B) => ({
    rootAddress: Address.optional().describe(
      'Wallet that authorized the session key'
    ),
    sessionAddress: Address.optional().describe('Address of the session key'),
    active: bool.optional().describe('Keys with any unexpired permission'),
  }),
  sessionKeyEvents: {
    rootAddress: Address.optional().describe(
      'Wallet that authorized the session key'
    ),
    sessionAddress: Address.optional().describe('Address of the session key'),
  },
}

/** Require at least one selector for a cross-data-set piece lookup. */
export function hasPieceSelector(q: {
  payer?: string
  pieceCid?: string
  rootCid?: string
  providerId?: string
}) {
  return (
    q.payer !== undefined ||
    q.pieceCid !== undefined ||
    q.rootCid !== undefined ||
    q.providerId !== undefined
  )
}

/** Message for {@link hasPieceSelector} failures. */
export const PIECE_SELECTOR_MESSAGE =
  'Provide at least one of payer, pieceCid, rootCid or providerId'

/** `GET /{network}/providers` query. */
export const ListProvidersQuery = PageQuery.extend(
  filters.providers(BooleanQuery)
)

/** `GET /{network}/data-sets` query. */
export const ListDataSetsQuery = PageQuery.extend(
  filters.dataSets(BooleanQuery)
)

/** `GET /{network}/data-sets/{dataSetId}/pieces` query. */
export const ListDataSetPiecesQuery = PageQuery.extend(
  filters.dataSetPieces(BooleanQuery)
)

/** `GET /{network}/pieces` query. */
export const ListPiecesQuery = PageQuery.extend(
  filters.pieces(BooleanQuery)
).refine(hasPieceSelector, { message: PIECE_SELECTOR_MESSAGE })

/** `GET /{network}/rails` query. */
export const ListRailsQuery = PageQuery.extend(filters.rails)

/** `GET /{network}/session-keys` query. */
export const ListSessionKeysQuery = PageQuery.extend(
  filters.sessionKeys(BooleanQuery)
)

/** `GET /{network}/session-keys/history` query. */
export const ListSessionKeyEventsQuery = PageQuery.extend(
  filters.sessionKeyEvents
)
