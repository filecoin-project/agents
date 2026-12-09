/**
 * Warnings for puts that create data sets. Data sets match on their exact
 * metadata, so a put creates one on a provider that has none for its kind of
 * upload: the first `--raw` put, the first put under a group key, or the
 * first put on a provider. Each new data set adds the flat per-data-set fee
 * to the burn rate while it holds pieces, and keeps its lifecycle reserve
 * locked until it is terminated.
 *
 * @see ../../../../docs/filecoin/architecture.md#what-a-put-costs
 */
import type { Operation } from '../state/operations.ts'
import { formatUsdfcShort } from '../usdfc.ts'
import type { PutWarning, UploadQuote } from './types.ts'

/** A `new_data_set` warning for each priced copy that would create one. */
export function plannedDataSetWarnings(quote: UploadQuote): PutWarning[] {
  return quote.copies.flatMap((copy) =>
    copy.dataSetId == null
      ? [
          {
            code: 'new_data_set' as const,
            providerId: copy.providerId.toString(),
            message: `Provider ${copy.providerId} has no data set for this upload, so the put creates one. It adds ${formatUsdfcShort(copy.rateIncreasePerMonth)} USDFC a month while it holds pieces and locks ${formatUsdfcShort(copy.lockup)} USDFC. ${formatUsdfcShort(copy.reserveLockup)} USDFC of that is a lifecycle reserve that stays locked until the data set is terminated.`,
          },
        ]
      : []
  )
}

/**
 * A `new_data_set` warning for each copy whose commit created its data set,
 * read from the checkpoint of a completed put. The checkpoint never changes
 * after the put, unlike the resource's copies, which a delete removes.
 */
export function createdDataSetWarnings(op: Operation): PutWarning[] {
  const { checkpoint } = op
  const primary = checkpoint.providerId &&
    checkpoint.dataSetId && {
      providerId: checkpoint.providerId,
      dataSetId: checkpoint.dataSetId,
    }
  const created = [
    checkpoint.commit?.kind === 'createDataSetAndAddPieces' && primary,
    // secondary-copy: remove this line to go back to one copy.
    checkpoint.secondary?.commit?.kind === 'createDataSetAndAddPieces' &&
      checkpoint.secondary.copy,
  ]
  return created.flatMap((copy) =>
    copy
      ? [
          {
            code: 'new_data_set' as const,
            providerId: copy.providerId,
            dataSetId: copy.dataSetId,
            message: `Created data set ${copy.dataSetId} on provider ${copy.providerId}. It adds the per-data-set fee to the burn rate while it holds pieces, and keeps its lifecycle reserve locked until it is terminated.`,
          },
        ]
      : []
  )
}
