import { defineHandler, isCliError, type Next } from 'clipact'
import type { App } from '../app.ts'
import { checkGroupInput, grantForPut, type PutGrant } from '../auth/grants.ts'
import { PUT_SCOPES } from '../auth/scopes.ts'
import {
  missingScopes,
  openSession,
  resolveCredentials,
} from '../auth/session.ts'
import { put } from '../commands/put.ts'
import { ErrorCodes, invalidInput } from '../errors.ts'
import {
  estimateEncryptedPut,
  estimatePut,
  type PutEstimate,
  startEncryptedPut,
  startPut,
} from '../storage/jobs.ts'
import { createSynapseBackend } from '../storage/synapse.ts'
import type { Placement, StorageBackend } from '../storage/types.ts'
import { formatUsdfc } from '../usdfc.ts'
import { appFor, jobContext } from './context.ts'

/**
 * Follow-up steps for a completed `filecoin put`. When an encrypted upload
 * used a one-off `--grant` or `FILECOIN_GRANT` override (`source: 'input'`),
 * `get` and `share` need that same input; commands stay plain so `FILECOIN_GRANT`
 * callers can run them directly, and descriptions tell `--grant` callers to
 * pass it again without echoing the Grant text.
 */
export function putNextSteps(
  resource: { ref: string; encrypted?: boolean | undefined },
  grantSource?: 'input' | 'config' | undefined
): Next[] {
  const fromInput = resource.encrypted && grantSource === 'input'
  return [
    {
      by: 'agent',
      command: `filecoin get ${resource.ref}`,
      description: fromInput
        ? 'Download, verify, and decrypt the stored content (pass the same --grant flag or keep FILECOIN_GRANT set)'
        : resource.encrypted
          ? 'Download, verify, and decrypt the stored content with the session Grants'
          : 'Download and verify the stored content',
    },
    ...(resource.encrypted
      ? [
          {
            by: 'agent' as const,
            command: `filecoin share ${resource.ref}`,
            description: fromInput
              ? 'Create a share link (pass the same --grant flag or keep FILECOIN_GRANT set) only if the user asks to share this upload (share links carry the decryption key and cannot be revoked)'
              : 'Create a share link only if the user asks to share this upload (share links carry the decryption key and cannot be revoked)',
          },
        ]
      : []),
    {
      by: 'agent',
      command: `filecoin inspect ${resource.ref} --check`,
      description: 'Check that the piece URL answers',
    },
  ]
}

/** How ready the session key is to sign a put. */
type Authorization =
  | 'ready'
  | 'login_required'
  | 'login_pending'
  | 'scopes_missing'
  | 'grant_required'

/** Format a selected placement for `put --dry-run` output. */
function formatEstimateProvider(placement: Placement) {
  return {
    id: placement.providerId.toString(),
    serviceUrl: placement.serviceURL,
    ...(placement.dataSetId == null
      ? {}
      : { dataSetId: placement.dataSetId.toString() }),
  }
}

/**
 * The Grant an encrypted put writes with, or undefined when the session
 * holds none that applies. Any other refusal is thrown.
 */
async function grantOrNone(
  app: App,
  group: string | undefined
): Promise<PutGrant | undefined> {
  const credentials = resolveCredentials(app)
  if (!credentials) return undefined
  try {
    return await grantForPut(app, credentials, group)
  } catch (error) {
    if (isCliError(error) && error.code === ErrorCodes.grantRequired) {
      return undefined
    }
    throw error
  }
}

/**
 * Store a file or directory as a UnixFS CAR, or with `--raw` a file as a raw
 * piece, with two copies on two providers. With `--encrypt` or `--group`,
 * encrypt it first with a Grant the session holds, and fail fast with
 * `grant_required` when none applies: `put` never starts a login. With
 * `--dry-run`, report what would be stored, where, and at what cost, without
 * signing, encrypting, uploading, or creating anything.
 */
export default defineHandler(put, async (ctx) => {
  const { input } = ctx
  const encrypt = input.encrypt || input.group != null
  if (encrypt && input.raw) {
    throw invalidInput(
      '--encrypt and --group store an encrypted CAR, so they cannot be combined with --raw.',
      'raw'
    )
  }
  const group = input.group == null ? undefined : checkGroupInput(input.group)
  const app = await appFor(ctx)
  const options = {
    path: input.path,
    name: input.name,
    providerId: input.provider == null ? undefined : BigInt(input.provider),
    raw: input.raw,
    includeHidden: input.includeHidden,
  }

  if (ctx.dryRun) {
    let backend: StorageBackend | undefined
    let authorization: Authorization = 'ready'
    let missing: string[] | undefined
    try {
      const sessionKey = openSession(app)
      missing = await missingScopes(app, sessionKey, PUT_SCOPES)
      if (missing.length > 0) authorization = 'scopes_missing'
      backend = createSynapseBackend(app, sessionKey)
    } catch (error) {
      if (!isCliError(error)) throw error
      if (error.code === ErrorCodes.authRequired)
        authorization = 'login_required'
      else if (error.code === ErrorCodes.loginPending)
        authorization = 'login_pending'
      else throw error
    }
    let estimate: PutEstimate
    let written = group
    if (encrypt) {
      const grant = backend ? await grantOrNone(app, group) : undefined
      if (backend && !grant && authorization === 'ready') {
        authorization = 'grant_required'
      }
      written = grant?.group ?? group
      estimate = await estimateEncryptedPut({
        ...options,
        group: written,
        network: app.network,
        dataSetMetadata: grant?.dataSetMetadata,
        backend,
        signal: ctx.signal,
      })
    } else {
      estimate = await estimatePut({ ...options, backend, signal: ctx.signal })
    }
    const { placement, secondaryPlacement, quote } = estimate
    return ctx.ok({
      dryRun: true,
      estimate: {
        kind: estimate.kind,
        name: estimate.name,
        size: estimate.size,
        files: estimate.files,
        ...(estimate.rootCid ? { rootCid: estimate.rootCid } : {}),
        ...(encrypt ? { encrypted: true } : {}),
        ...(encrypt && written != null ? { group: written } : {}),
        network: app.network,
        authorization,
        ...(missing?.length ? { missingScopes: missing } : {}),
        ...(placement ? { provider: formatEstimateProvider(placement) } : {}),
        // secondary-copy: remove to go back to one copy.
        ...(secondaryPlacement
          ? { secondaryProvider: formatEstimateProvider(secondaryPlacement) }
          : {}),
        ...(quote
          ? {
              cost: {
                token: 'USDFC' as const,
                ready: quote.ready,
                depositNeeded: formatUsdfc(quote.depositNeeded),
                needsApproval: quote.needsApproval,
                rateIncreasePerMonth: formatUsdfc(quote.rateIncreasePerMonth),
                ratePerMonth: formatUsdfc(quote.ratePerMonth),
                lockup: formatUsdfc(quote.lockup),
                newDataSets: quote.copies.filter(
                  (copy) => copy.dataSetId == null
                ).length,
                burnRatePerMonthAfter: formatUsdfc(quote.burnRatePerMonthAfter),
                availableFundsAfter: formatUsdfc(quote.availableFundsAfter),
                ...(quote.runwayDaysAfter == null
                  ? {}
                  : { runwayDaysAfter: quote.runwayDaysAfter }),
                copies: quote.copies.map((copy) => ({
                  providerId: copy.providerId.toString(),
                  ...(copy.dataSetId == null
                    ? {}
                    : { dataSetId: copy.dataSetId.toString() }),
                  rateIncreasePerMonth: formatUsdfc(copy.rateIncreasePerMonth),
                  dataSetRatePerMonth: formatUsdfc(copy.dataSetRatePerMonth),
                  lockup: formatUsdfc(copy.lockup),
                  reserveLockup: formatUsdfc(copy.reserveLockup),
                })),
                ...(quote.ready ? {} : { fundingUrl: quote.fundingUrl }),
              },
            }
          : {}),
        ...(estimate.warnings ? { warnings: estimate.warnings } : {}),
        checkedAt: new Date().toISOString(),
      },
    })
  }

  const job = await jobContext(app, PUT_SCOPES, ctx)
  let result: Awaited<ReturnType<typeof startPut>>
  let grantSource: 'input' | 'config' | undefined
  if (encrypt) {
    const credentials = resolveCredentials(app)
    if (!credentials) throw new Error('jobContext returned without a session.')
    const grant = await grantForPut(app, credentials, group)
    grantSource = grant.held.source
    result = await startEncryptedPut(job, {
      path: options.path,
      name: options.name,
      providerId: options.providerId,
      includeHidden: options.includeHidden,
      group: grant.group,
      dataSetMetadata: grant.dataSetMetadata,
      network: app.network,
      credentials: {
        sessionKey: credentials.privateKey,
        walletAddress: credentials.rootAddress,
        chainId: app.chain.id,
        groupKeyId: grant.held.groupKeyId,
        grants: grant.held.grants,
      },
    })
  } else {
    result = await startPut(job, options)
  }
  return ctx.ok(
    { dryRun: false, ...result, state: 'ready' },
    { next: putNextSteps(result.resource, grantSource) }
  )
})
