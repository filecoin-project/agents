import type { DataSetInfo } from '@filecoin-project/encryption/group-key'
import type { Commit } from '@filoz/synapse-core/sp'
import type { MetadataObject } from '@filoz/synapse-core/utils'
import type { ResolvedLocation } from '@filoz/synapse-core/warm-storage'
import type { Address, Hex } from 'viem'
import type { SecondaryCopyBackend } from './secondary-copy.ts'

/** The [fetch](https://fetch.spec.whatwg.org/#fetch-method) call used for uploads and downloads. */
export type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>

/** Provider and data set chosen for one copy of an upload. */
export type Placement = {
  providerId: bigint
  serviceURL: string
  payee: Address
  /** Existing data set to add to; `undefined` when a new one is created. */
  dataSetId?: bigint
  clientDataSetId?: bigint
}

/** A {@link Placement} saved as JSON: IDs are decimal strings. */
export type SavedPlacement = {
  providerId: string
  serviceURL: string
  payee: string
  dataSetId?: string
  clientDataSetId?: string
}

/** Convert a Warm Storage {@link ResolvedLocation} into a {@link Placement}. */
export function toPlacement(location: ResolvedLocation): Placement {
  const { provider, dataSetId, clientDataSetId } = location
  return {
    providerId: provider.id,
    serviceURL: provider.pdp.serviceURL,
    payee: provider.payee,
    ...(dataSetId == null || clientDataSetId == null
      ? {}
      : { dataSetId, clientDataSetId }),
  }
}

/** Serialize a {@link Placement} to JSON-safe decimal strings. */
export function toSavedPlacement(placement: Placement): SavedPlacement {
  return {
    providerId: placement.providerId.toString(),
    serviceURL: placement.serviceURL,
    payee: placement.payee,
    ...(placement.dataSetId == null || placement.clientDataSetId == null
      ? {}
      : {
          dataSetId: placement.dataSetId.toString(),
          clientDataSetId: placement.clientDataSetId.toString(),
        }),
  }
}

/** Rebuild a {@link Placement} from saved JSON fields, or `undefined` if incomplete. */
export function fromSavedPlacement(saved: SavedPlacement): Placement
export function fromSavedPlacement(
  saved: Partial<SavedPlacement>
): Placement | undefined
export function fromSavedPlacement(
  saved: Partial<SavedPlacement>
): Placement | undefined {
  if (!(saved.providerId && saved.serviceURL && saved.payee)) return undefined
  return {
    providerId: BigInt(saved.providerId),
    serviceURL: saved.serviceURL,
    payee: saved.payee as Address,
    ...(saved.dataSetId && saved.clientDataSetId
      ? {
          dataSetId: BigInt(saved.dataSetId),
          clientDataSetId: BigInt(saved.clientDataSetId),
        }
      : {}),
  }
}

/**
 * A commit the provider accepted, awaiting confirmation on chain. The signed
 * `extraData` and the piece count stay in the saved {@link Commit}, which
 * recovers the piece IDs if the receipt wait times out.
 */
export type Submission = { transactionHash: Hex }

/** A confirmed piece in a data set. */
export type CommittedPiece = { dataSetId: bigint; pieceId: bigint }

/**
 * What one copy of an upload costs. Amounts are USDFC base units, and
 * monthly amounts cover 30 days, as `filecoin status` counts them.
 */
export type CopyQuote = {
  providerId: bigint
  /** Existing data set to add to; `undefined` when the upload creates one. */
  dataSetId?: bigint
  /**
   * What the copy adds to the burn rate. A data set that holds pieces adds
   * only the storage rate of the new bytes. A new or emptied data set also
   * adds the flat per-data-set fee.
   */
  rateIncreasePerMonth: bigint
  /** Rate of the copy's data set after the upload, flat fee included. */
  dataSetRatePerMonth: bigint
  /**
   * Funds the copy locks: the rate increase for the 30-day lockup period,
   * plus the {@link CopyQuote.reserveLockup}.
   */
  lockup: bigint
  /**
   * The part of `lockup` that goes into the data set's lifecycle reserve: a
   * new data set's initial reserve, or a top-up of an existing one. It stays
   * locked until the data set is terminated.
   */
  reserveLockup: bigint
}

/**
 * What storing `size` bytes at every placement costs the payer now, and the
 * account it leaves. Amounts are USDFC base units.
 */
export type UploadQuote = {
  /** The payer can upload without depositing or approving anything. */
  ready: boolean
  /** USDFC base units to deposit first. */
  depositNeeded: bigint
  /** The payer must approve Warm Storage as an operator first. */
  needsApproval: boolean
  /** Each priced copy, in placement order. */
  copies: CopyQuote[]
  /** What the upload adds to the burn rate, every copy together. */
  rateIncreasePerMonth: bigint
  /**
   * Rate of the data sets the upload touches after it, every copy
   * together. Not what the upload adds: see `rateIncreasePerMonth`.
   */
  ratePerMonth: bigint
  /** Funds locked by this upload, every copy together. */
  lockup: bigint
  /** The account's burn rate after the upload. */
  burnRatePerMonthAfter: bigint
  /** Available funds after the upload's lockup, never below zero. */
  availableFundsAfter: bigint
  /**
   * Whole days the available funds last after the upload, at the burn rate
   * after it; absent when nothing would be spent.
   */
  runwayDaysAfter?: number
  /** Console link that prefills the Warm Storage approval and any deposit. */
  fundingUrl: string
}

/**
 * Something a put or its dry run reports because the result costs more or
 * keeps fewer copies than a plain put into existing data sets:
 * `new_data_set` when a copy creates a data set, `one_copy` when a dry run
 * found no second provider, and `missing_copy` when a put kept fewer copies
 * than it asked for.
 */
export type PutWarning = {
  code: 'new_data_set' | 'one_copy' | 'missing_copy'
  message: string
  providerId?: string
  dataSetId?: string
}

/**
 * Storage operations used by put and delete jobs. The synapse-core
 * implementation lives in `synapse.ts`; tests substitute a fake so
 * orchestration and resume logic run without a provider or chain. A backend
 * is built for one invocation and cancels its own calls when that
 * invocation's signal aborts.
 */
// secondary-copy: drop `extends SecondaryCopyBackend` to go back to one copy.
export interface StorageBackend extends SecondaryCopyBackend {
  /** Choose one provider, preferring an existing data set with `metadata`. */
  selectPlacement(options: {
    metadata: MetadataObject
    providerId?: bigint | undefined
  }): Promise<Placement>
  /**
   * The payer's data sets with their metadata, for the encryption package's
   * check that a Grant's group key agrees with the chain. A data set that is
   * not live, or whose PDP service ended, is marked `isLive: false`.
   */
  listDataSets(): Promise<DataSetInfo[]>
  /**
   * Price an upload of `size` bytes to each placement together and check
   * the payer's readiness for all of them.
   */
  quote(options: {
    size: number
    placements: readonly Placement[]
  }): Promise<UploadQuote>
  /** Whether the provider already holds the piece. */
  hasPiece(options: { serviceURL: string; pieceCid: string }): Promise<boolean>
  /** Upload bytes and wait until the provider has parked the piece. */
  upload(options: {
    serviceURL: string
    path: string
    size: number
    pieceCid: string
  }): Promise<void>
  /**
   * Upload a stream of `size` bytes, compute its PieceCID on the way, and
   * wait until the provider has parked the piece. Used for CARs, whose
   * PieceCID is unknown until their bytes are written.
   */
  uploadStream(options: {
    serviceURL: string
    data: AsyncIterable<Uint8Array>
    size: number
  }): Promise<{ pieceCid: string }>
  /**
   * Sign a commit without sending it: create-and-add when the placement has
   * no data set, add otherwise. The nonce and client data set ID are chosen
   * here. The commit is JSON-safe and saved before it is sent.
   */
  signCommit(options: {
    placement: Placement
    pieceCid: string
    metadata: MetadataObject
    pieceMetadata: MetadataObject
  }): Promise<Commit>
  /** Send a signed commit to the provider. */
  submitCommit(options: {
    serviceURL: string
    commit: Commit
  }): Promise<Submission>
  /**
   * Find a commit on chain by the nonce in its signed `extraData`. Returns
   * the piece when FWSS has recorded the nonce, or `undefined` when the
   * commit has not landed.
   */
  findCommit(options: { commit: Commit }): Promise<CommittedPiece | undefined>
  /**
   * Wait on chain for a submitted commit. Throws `commit_rejected` when the
   * transaction reverted or did not add the piece.
   */
  waitForCommit(options: {
    commit: Commit
    transactionHash: Hex
  }): Promise<CommittedPiece>
  /**
   * Read a piece on chain before a delete signs its removal: the data set's
   * payer, and whether the piece is live, already scheduled for removal, or
   * gone. A data set that no longer exists reports `removed`.
   */
  pieceState(options: { dataSetId: bigint; pieceId: bigint }): Promise<{
    payer?: string
    state: 'live' | 'scheduled' | 'removed'
  }>
  /** Sign and submit a piece removal. */
  schedulePieceRemoval(options: {
    serviceURL: string
    dataSetId: bigint
    pieceId: bigint
  }): Promise<{ transactionHash: Hex }>
  /**
   * Wait on chain for a removal and report whether its transaction
   * scheduled the piece for removal.
   */
  waitForRemoval(options: {
    transactionHash: Hex
    dataSetId: bigint
    pieceId: bigint
  }): Promise<{ scheduled: boolean }>
}
