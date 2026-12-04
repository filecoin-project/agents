import * as ERC20 from '@filoz/synapse-core/erc20'
import * as Pay from '@filoz/synapse-core/pay'
import {
  FwssPermissions,
  getExpirations,
} from '@filoz/synapse-core/session-key'
import * as WarmStorage from '@filoz/synapse-core/warm-storage'
import { defineHandler, isCliError } from 'clipact'
import { formatEther, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { getBalance } from 'viem/actions'
import { describeGrants } from '../auth/grants.ts'
import {
  buildConsoleUrl,
  buildFundingUrl,
  targetBalance,
} from '../auth/login.ts'
import { resolveCredentials } from '../auth/session.ts'
import { status } from '../commands/status.ts'
import { ErrorCodes } from '../errors.ts'
import { describeRunway } from '../runway.ts'
import { formatUsdfc } from '../usdfc.ts'
import { appFor } from './context.ts'

/** Nominal upload size used to check readiness: 1 MiB. */
const PROBE_SIZE = 1n << 20n

/**
 * Report the session, its scope expiries and group key Grants, the wallet and Filecoin Pay
 * balances, the runway, the stored bytes, and whether the payer can upload.
 * A missing or pending session is a state to report, not an error.
 */
export default defineHandler(status, async (ctx) => {
  const app = await appFor(ctx)
  let credentials: ReturnType<typeof resolveCredentials>
  try {
    credentials = resolveCredentials(app)
  } catch (error) {
    if (isCliError(error) && error.code === ErrorCodes.loginPending) {
      const session = app.config.get(`sessions.${app.network}`)
      const { url } = error.details as { url: string }
      return ctx.ok({
        network: app.network,
        session: {
          state: 'pending',
          ...(session ? { address: session.address } : {}),
          url,
        },
      })
    }
    throw error
  }
  if (!credentials) {
    return ctx.ok({ network: app.network, session: { state: 'none' } })
  }
  const root = credentials.rootAddress
  const signer = privateKeyToAccount(credentials.privateKey as Hex).address
  const [expirations, summary, costs, fil, usdfc, storage, encryption] =
    await Promise.all([
      getExpirations(app.client, {
        address: root,
        sessionKeyAddress: signer,
        permissions: Object.values(FwssPermissions),
      }),
      Pay.getAccountSummary(app.client, { address: root }),
      WarmStorage.getUploadCosts(app.client, {
        clientAddress: root,
        pieceSizes: [PROBE_SIZE],
        isNewDataSet: true,
      }),
      getBalance(app.client, { address: root }),
      ERC20.balance(app.client, { address: root }),
      WarmStorage.getAccountTotalStorageSize(app.client, { address: root }),
      describeGrants(app, credentials),
    ])
  const now = BigInt(Math.floor(Date.now() / 1000))
  const scopes = Object.fromEntries(
    Object.entries(FwssPermissions).map(([id, permission]) => {
      const expiry = expirations[permission] ?? 0n
      return [
        id,
        expiry > now
          ? new Date(Number(expiry) * 1000).toISOString()
          : expiry > 0n
            ? 'expired'
            : 'not granted',
      ]
    })
  )
  return ctx.ok({
    network: app.network,
    session: {
      state: 'active',
      source: credentials.source,
      address: signer,
      rootAddress: root,
      scopes,
      ...(encryption ? { encryption } : {}),
    },
    // FIL has 18 decimals, like ether.
    wallet: { fil: formatEther(fil), usdfc: formatUsdfc(usdfc.value) },
    account: {
      token: 'USDFC',
      funds: formatUsdfc(summary.funds),
      availableFunds: formatUsdfc(summary.availableFunds),
      debt: formatUsdfc(summary.debt),
      locked: formatUsdfc(summary.totalLockup),
      rateLockup: formatUsdfc(summary.totalRateBasedLockup),
      fixedLockup: formatUsdfc(summary.totalFixedLockup),
      burnRatePerMonth: formatUsdfc(summary.lockupRatePerMonth),
      ...describeRunway(summary),
      ready: costs.ready,
      needsApproval: costs.needsFwssMaxApproval,
      depositNeeded: formatUsdfc(costs.depositNeeded),
      ...(costs.ready
        ? {}
        : {
            fundingUrl: buildFundingUrl({
              consoleUrl: app.consoleUrl,
              network: app.network,
              tags: app.linkTags,
              deposit: costs.depositNeeded,
              balance: targetBalance({
                ...summary,
                depositNeeded: costs.depositNeeded,
              }),
            }),
          }),
      consoleUrl: buildConsoleUrl({
        consoleUrl: app.consoleUrl,
        tags: app.linkTags,
      }),
    },
    storage: {
      dataSets: storage.datasetCount,
      size: Number(storage.totalSizeBytes),
    },
  })
})
