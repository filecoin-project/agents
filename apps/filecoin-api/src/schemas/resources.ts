import { z } from '@hono/zod-openapi'
import { AddressOut, IsoTime, Metadata, TokenAmount, Uint } from './common.ts'

/**
 * Storage provider from the ServiceProviderRegistry, with Warm Storage
 * approval state.
 *
 * @see https://github.com/FilOzone/filecoin-services
 */
export const ProviderSchema = z
  .object({
    providerId: Uint,
    address: AddressOut.openapi({
      description:
        'Worker address (serviceProvider) that controls the registration',
    }),
    payee: AddressOut.nullable().openapi({
      description: "Address that receives the provider's Warm Storage payments",
    }),
    name: z.string().nullable(),
    serviceUrl: z.string().nullable(),
    active: z.boolean().nullable(),
    pdpProductActive: z.boolean().nullable(),
    approved: z.boolean().nullable(),
    endorsed: z.boolean().nullable(),
    createdAtBlock: Uint.nullable(),
    updatedAtBlock: Uint.nullable(),
  })
  .openapi('Provider')

/** Provider response item. */
export type Provider = z.infer<typeof ProviderSchema>

/** Client address that pays for a data set. */
const Payer = AddressOut.openapi({
  description: 'Client address that pays for the data set',
})

/** Warm Storage data set (a PDP proof set paid by its payer). */
export const DataSetSchema = z
  .object({
    dataSetId: Uint,
    providerId: Uint.nullable(),
    payer: Payer.nullable(),
    source: z.string().nullable(),
    metadata: Metadata,
    withCdn: z.boolean().nullable(),
    withIpfsIndexing: z.boolean().nullable(),
    pdpEndEpoch: Uint.nullable(),
    pdpRailId: Uint.openapi({
      description: 'Current Filecoin Pay storage rail',
    }),
    cacheMissRailId: Uint.nullable().openapi({
      description: 'Current CDN cache-miss rail; null without CDN',
    }),
    cdnRailId: Uint.nullable().openapi({
      description: 'CDN rail; null without CDN',
    }),
    deleted: z.boolean().nullable(),
    createdAtBlock: Uint.nullable(),
    updatedAtBlock: Uint.nullable(),
  })
  .openapi('DataSet')

/** Data set response item. */
export type DataSet = z.infer<typeof DataSetSchema>

/** Piece stored in a data set. */
export const PieceSchema = z
  .object({
    dataSetId: Uint,
    pieceId: Uint,
    pieceCid: z.string().nullable().openapi({ description: 'PieceCID (v2)' }),
    rootCid: z.string().nullable().openapi({
      description:
        'IPFS root CID from the `ipfsRootCID` piece metadata, as a base32 CIDv1; null when the metadata is missing or not a CID',
    }),
    size: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Bytes before padding' }),
    metadata: Metadata,
    removed: z.boolean().nullable(),
    addedAtBlock: Uint.nullable(),
    removedAtBlock: Uint.nullable(),
    updatedAtBlock: Uint.nullable(),
  })
  .openapi('Piece')

/** Piece response item. */
export type Piece = z.infer<typeof PieceSchema>

/** Piece with the payer and provider of its data set. */
export const PieceWithDataSetSchema = PieceSchema.extend({
  payer: Payer.nullable(),
  providerId: Uint.nullable(),
}).openapi('PieceWithDataSet')

/** Piece with data set context response item. */
export type PieceWithDataSet = z.infer<typeof PieceWithDataSetSchema>

/** Rail lifecycle state. */
export const RailStateSchema = z
  .enum(['active', 'terminated', 'finalized'])
  .openapi({ description: 'Rail lifecycle state' })

/** Decimals of the rail's payment token. */
const Decimals = z.number().int().nullable().openapi({
  description:
    'Decimals of the payment token; null for a token the API does not know, whose amounts stay in base units',
  example: 18,
})

/**
 * Filecoin Pay payment rail, derived from rail events. A finalized rail keeps
 * its last terms, though the contract zeroes them. Amounts are in token
 * units.
 *
 * @see https://github.com/FilOzone/filecoin-pay
 */
export const RailSchema = z
  .object({
    railId: Uint,
    state: RailStateSchema,
    payer: AddressOut,
    payee: AddressOut,
    token: AddressOut,
    decimals: Decimals,
    operator: AddressOut,
    validator: AddressOut,
    serviceFeeRecipient: AddressOut,
    commissionRateBps: Uint,
    paymentRate: TokenAmount.openapi({
      description:
        'Current payment rate per epoch (30 seconds, 2,880 a day) in token units',
    }),
    lockupPeriod: Uint.openapi({ description: 'Lockup period in epochs' }),
    fixedLockup: TokenAmount,
    endEpoch: Uint.nullable(),
    terminatedBy: AddressOut.nullable(),
    settledUpTo: Uint.openapi({
      description: 'Epoch the rail is settled up to',
    }),
    totalSettledAmount: TokenAmount,
    totalNetPayeeAmount: TokenAmount,
    totalOneTimeAmount: TokenAmount.openapi({
      description: 'Sum of one-time payments, such as Warm Storage CDN usage',
    }),
    totalOneTimeNetPayeeAmount: TokenAmount,
    dataSetId: Uint.nullable().openapi({
      description:
        'Warm Storage data set the rail currently pays for; null for other operators or rails replaced by payee retargeting',
    }),
    createdAtBlock: Uint,
    createdAt: IsoTime,
  })
  .openapi('Rail')

/** Rail response item. */
export type Rail = z.infer<typeof RailSchema>

/** One rail settlement event. Amounts are in the rail's token units. */
export const SettlementSchema = z
  .object({
    railId: Uint,
    decimals: Decimals,
    totalSettledAmount: TokenAmount,
    totalNetPayeeAmount: TokenAmount,
    operatorCommission: TokenAmount,
    networkFee: TokenAmount,
    settledUpTo: Uint,
    blockNumber: Uint,
    timestamp: IsoTime,
    txHash: z.string(),
  })
  .openapi('Settlement')

/** Settlement response item. */
export type Settlement = z.infer<typeof SettlementSchema>

/** Wallet that authorized a session key: the registry's `identity`. */
const RootAddress = AddressOut.openapi({
  description:
    'Wallet that authorized the session key (`identity` in the SessionKeyRegistry)',
})

/** Session key address: the registry's `signer`. */
const SessionAddress = AddressOut.openapi({
  description:
    'Address of the session key (`signer` in the SessionKeyRegistry)',
})

/** Expiry of a session key permission. */
const ExpiresAt = IsoTime.nullable().openapi({
  description:
    'ISO 8601 expiry; null when revoked. An expiry later than the year 275760 is +275760-09-13T00:00:00.000Z',
})

/** Current expiry of one session key permission. */
export const SessionKeyPermissionSchema = z
  .object({
    permission: z.string().openapi({
      description: 'EIP-712 typehash the session key may sign for',
    }),
    name: z.string().nullable().openapi({
      description:
        'Permission id for a known typehash, as `filecoin login --scopes` and the Filecoin Pay console take it; null for an unknown typehash',
      example: 'createDataSet',
    }),
    expiresAt: ExpiresAt,
    active: z.boolean(),
    origin: z.string().nullable(),
    blockNumber: Uint.openapi({
      description: 'Block of the event that last set this permission',
    }),
  })
  .openapi('SessionKeyPermission')

/**
 * Session key authorized by a root wallet in the SessionKeyRegistry.
 *
 * @see https://github.com/FilOzone/SessionKeyRegistry
 */
export const SessionKeySchema = z
  .object({
    rootAddress: RootAddress,
    sessionAddress: SessionAddress,
    active: z.boolean().openapi({
      description: 'Whether any permission is unexpired',
    }),
    expiresAt: ExpiresAt.openapi({
      description:
        'Latest permission expiry; null when every permission is revoked. An expiry later than the year 275760 is +275760-09-13T00:00:00.000Z',
    }),
    updatedAtBlock: Uint,
    permissions: z.array(SessionKeyPermissionSchema),
  })
  .openapi('SessionKey')

/** Session key response item. */
export type SessionKey = z.infer<typeof SessionKeySchema>

/** Raw SessionKeyRegistry `AuthorizationsUpdated` event. */
export const SessionKeyEventSchema = z
  .object({
    rootAddress: RootAddress,
    sessionAddress: SessionAddress,
    expiresAt: ExpiresAt,
    permissions: z.array(z.string()).openapi({
      description: 'EIP-712 typehashes the event sets',
    }),
    origin: z.string().nullable(),
    blockNumber: Uint,
    timestamp: IsoTime,
    txHash: z.string(),
  })
  .openapi('SessionKeyEvent')

/** Session key event response item. */
export type SessionKeyEvent = z.infer<typeof SessionKeyEventSchema>

/** Indexer block position. */
export const CheckpointSchema = z
  .object({
    blockNumber: Uint,
    timestamp: IsoTime,
  })
  .openapi('Checkpoint')

/** Indexer progress for one schema. */
export const IndexerStatusSchema = z
  .object({
    schema: z.string(),
    chainName: z.string(),
    chainId: z.number().int(),
    latest: CheckpointSchema.nullable(),
    safe: CheckpointSchema.nullable(),
    finalized: CheckpointSchema.nullable(),
  })
  .openapi('IndexerStatus')

/** Network status. */
export const StatusSchema = z
  .object({
    network: z.string(),
    chainId: z.number().int(),
    indexers: z.array(IndexerStatusSchema),
  })
  .openapi('Status')

/** Status response body. */
export type Status = z.infer<typeof StatusSchema>
