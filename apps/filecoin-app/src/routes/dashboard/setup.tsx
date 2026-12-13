import { Accordion } from '@base-ui/react/accordion'
import { verifyKeyAgreementKey } from '@filecoin-project/encryption/grant'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { TriangleAlertIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { formatUnits } from 'viem'
import { useDashboard } from '@/components/dashboard-context'
import { PageHeader } from '@/components/page-header'
import {
  type AvailableFunds,
  FundsStep,
  useSetupFunds,
} from '@/components/setup/funds-step'
import { GrantDelivery, GroupKeyStep } from '@/components/setup/group-key-step'
import { RequestSummary } from '@/components/setup/request-summary'
import {
  SessionKeyStep,
  useKeyGrant,
} from '@/components/setup/session-key-step'
import { SwitchNetwork } from '@/components/setup/switch-network'
import {
  useWarmStorageApproval,
  WarmStorageStep,
} from '@/components/setup/warm-storage-step'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { SETUP_STATUS_DESCRIPTION } from '@/components/webmcp-tools'
import { useWebMcpTool } from '@/hooks/use-webmcp-tool'
import { NETWORK_LABELS } from '@/lib/networks'
import {
  parseSetupLink,
  SETUP_LINK_ERRORS,
  type SetupRequest,
  setupSearchSchema,
} from '@/lib/setup-request'
import {
  fundsOffer,
  isSetupComplete,
  readDepositBaseline,
  type Shortfall,
  shortfall,
  writeDepositBaseline,
} from '@/lib/setup-status'

export const Route = createFileRoute('/dashboard/setup')({
  validateSearch: setupSearchSchema,
  component: SetupPage,
})

/** USDFC base units as a decimal string, for tool results. */
const usdfc = (value: bigint) => formatUnits(value, 18)

/**
 * `get_setup_status` while the page offers no steps: the link cannot be
 * used, or the wallet is on the other network.
 *
 * @param props.status - What the tool reports.
 */
function BlockedStatusTool(props: { status: Record<string, unknown> }) {
  const { address, network } = useDashboard()
  useWebMcpTool({
    name: 'get_setup_status',
    description: SETUP_STATUS_DESCRIPTION,
    inputSchema: { type: 'object', properties: {} },
    execute: () => ({
      walletConnected: true,
      wallet: address,
      network,
      complete: false,
      ...props.status,
    }),
    annotations: { readOnlyHint: true },
  })
  return null
}

/**
 * For a request with a deposit but no balance: the account's funds when this
 * tab first opened it, so the funds step can tell the deposit went in. Kept
 * in session storage, so a reload in this tab keeps it, and scoped to the
 * link's key and amount so a later request is not counted as done by an
 * earlier deposit. `null` until known, or when the request needs none.
 *
 * @param request - The setup request.
 * @param funds - {@link AvailableFunds}
 */
function useDepositBaseline(request: SetupRequest, funds: AvailableFunds) {
  const { address, network } = useDashboard()
  const wanted =
    request.deposit !== null &&
    request.balance === null &&
    funds.state === 'ready'
  const key = [
    'filecoin-app-setup-deposit-baseline',
    network,
    address.toLowerCase(),
    request.sessionKey?.address ?? 'no-key',
    request.deposit,
  ].join(':')
  const current = funds.state === 'ready' ? funds.funds : null
  const [baseline, setBaseline] = useState<bigint | null>(null)
  useEffect(() => {
    if (!wanted || baseline !== null || current === null) return
    let stored: string | null = null
    try {
      stored = window.sessionStorage.getItem(key)
    } catch {
      // Storage can be blocked; the baseline then lasts until this page closes.
    }
    const kept = readDepositBaseline(stored, Date.now())
    if (kept !== null) {
      setBaseline(kept)
      return
    }
    try {
      window.sessionStorage.setItem(
        key,
        writeDepositBaseline(current, Date.now())
      )
    } catch {
      // As above.
    }
    setBaseline(current)
  }, [wanted, baseline, current, key])
  return wanted ? baseline : null
}

/**
 * Read permissions, approval and funds from the chain. Only this visit
 * knows whether the owner issued an off-chain encryption Grant.
 *
 * @param props.request - The setup request.
 */
function SetupSteps(props: { request: SetupRequest }) {
  const { address, network } = useDashboard()
  const { request } = props
  const key = request.sessionKey
  const authorization = key?.scopes.length ? key : null
  const { grant, expirations } = useKeyGrant(authorization)
  const [delivery, setDelivery] = useState('')
  const issued = !!delivery
  const approval = useWarmStorageApproval(request.unlimitedApproval)
  // An approval-only request never shows funds, so it reads none.
  const { funds, wallet } = useSetupFunds(!request.approvalOnly)
  const baseline = useDepositBaseline(request, funds)
  // A deposit is measured from the baseline, so nothing is offered until it is known:
  // a deposit sent before the first read would otherwise be asked for again.
  const awaitingBaseline =
    request.deposit !== null && request.balance === null && baseline === null
  const liveMissing =
    funds.state === 'loading' || awaitingBaseline
      ? null
      : shortfall({
          // An unreadable balance counts as empty, so the steps offered still work.
          available: funds.state === 'ready' ? funds.available : 0n,
          debt: funds.state === 'ready' ? funds.debt : 0n,
          funds: funds.state === 'ready' ? funds.funds : 0n,
          baseline,
          deposit: request.deposit,
          balance: request.balance,
        })
  // Once Filecoin Pay holds what the request asks for, the funds stay counted for this
  // visit: lockup keeps drawing the balance down, and a step that reopened a cent short
  // would take back "Setup complete" while the tool carries on. A reload checks again.
  const [fundsReached, setFundsReached] = useState(false)
  useEffect(() => {
    if (funds.state === 'ready' && liveMissing?.kind === 'none') {
      setFundsReached(true)
    }
  }, [funds.state, liveMissing?.kind])
  const missing: Shortfall | null = fundsReached
    ? { kind: 'none' }
    : liveMissing
  const offer = fundsOffer({
    missing,
    walletUsdfc: wallet,
    approval: approval.state,
  })
  const complete = isSetupComplete({
    keyRequested: authorization !== null,
    grantPending: !!key?.keyAgreement && !issued,
    grant,
    approved: approval.state === 'approved',
    fundsCovered: request.approvalOnly || missing?.kind === 'none',
  })
  const approvalNumber = authorization ? 2 : 1
  const completedSteps = [
    ...(authorization ? [grant.state === 'authorized'] : []),
    approval.state === 'approved',
    ...(request.approvalOnly ? [] : [offer === 'done']),
    ...(key?.keyAgreement ? [issued] : []),
  ]
  // Follow the first unfinished step unless the owner chose another one.
  // A step opened for review after completion stays open.
  const [review, setReview] = useState<{
    number: number
    wasComplete: boolean
  } | null>(null)
  if (review && !review.wasComplete && completedSteps[review.number - 1]) {
    setReview(null)
  }
  // Zero means the owner collapsed the open step or all steps are complete.
  const open = review?.number ?? completedSteps.indexOf(false) + 1

  useWebMcpTool({
    name: 'get_setup_status',
    description: SETUP_STATUS_DESCRIPTION,
    inputSchema: { type: 'object', properties: {} },
    execute: () => ({
      walletConnected: true,
      wallet: address,
      network,
      requestedNetwork: request.network ?? network,
      wrongNetwork: false,
      complete,
      sessionKey: authorization
        ? {
            signer: authorization.address,
            requestedScopes: authorization.scopes,
            state: grant.state,
            grantedScopes:
              grant.state === 'authorized'
                ? authorization.scopes
                : grant.state === 'partial'
                  ? grant.granted
                  : [],
            authorized: grant.state === 'authorized',
            expiresAt:
              grant.state === 'authorized'
                ? new Date(Number(grant.expiresAt) * 1000).toISOString()
                : null,
          }
        : null,
      encryptionGrant: key?.keyAgreement
        ? { signer: key.address, issued }
        : null,
      warmStorage: {
        state: approval.state,
        unlimitedRequired: request.unlimitedApproval,
      },
      warmStorageApproved: approval.state === 'approved',
      funds: request.approvalOnly
        ? null
        : {
            availableFunds:
              funds.state === 'ready' ? usdfc(funds.available) : null,
            debt: funds.state === 'ready' ? usdfc(funds.debt) : null,
            walletUsdfc:
              wallet.state === 'ready' ? usdfc(wallet.balance) : null,
            requestedDeposit: request.deposit,
            requestedBalance: request.balance,
            missing:
              missing === null
                ? null
                : missing.kind === 'amount'
                  ? usdfc(missing.amount)
                  : missing.kind,
            offer,
          },
      nextStep: complete
        ? issued
          ? 'Ask the user to copy the Grant into their CLI before leaving this page.'
          : 'Setup is complete. The tool that sent the link can carry on.'
        : 'The user approves each step on this page in their wallet. Agents cannot sign for them.',
    }),
    annotations: { readOnlyHint: true },
  })

  return (
    <>
      <RequestSummary complete={complete} request={request} />
      <div className="flex min-w-0 flex-col gap-5">
        <Accordion.Root
          className="divide-y overflow-clip rounded-2xl border bg-card"
          keepMounted
          onValueChange={([number = 0]) =>
            setReview({ number, wasComplete: !!completedSteps[number - 1] })
          }
          value={open ? [open] : []}
        >
          {authorization ? (
            <SessionKeyStep
              expiries={expirations.data}
              grant={grant}
              number={1}
              request={authorization}
            />
          ) : null}
          <WarmStorageStep
            approval={approval}
            deposit={
              !request.approvalOnly && offer === 'with-approval'
                ? missing
                : null
            }
            number={approvalNumber}
            walletUsdfc={wallet.state === 'ready' ? wallet.balance : undefined}
          />
          {request.approvalOnly ? null : (
            <FundsStep
              balance={request.balance}
              deposit={request.deposit}
              funds={funds}
              missing={missing}
              number={approvalNumber + 1}
              offer={offer}
              wallet={wallet}
            />
          )}
          {key?.keyAgreement ? (
            <GroupKeyStep
              agreement={key.keyAgreement}
              bearer={key.address}
              days={key.days}
              expires={grant.state === 'authorized' ? grant.expiresAt : null}
              issued={issued}
              number={completedSteps.length}
              onIssued={setDelivery}
              waiting={
                !!authorization &&
                (grant.state !== 'authorized' ||
                  expirations.isError ||
                  expirations.isFetching)
              }
            />
          ) : null}
        </Accordion.Root>
        {delivery ? <GrantDelivery delivery={delivery} /> : null}
      </div>
    </>
  )
}

/**
 * Review page for a setup request from a link or an agent: authorize a
 * session key, approve Warm Storage, issue a Grant, or fund Filecoin Pay.
 * Verify the Grant recipient before offering any wallet action.
 */
function SetupPage() {
  const { address, network } = useDashboard()
  const search = Route.useSearch()
  const parsed = useMemo(() => parseSetupLink(search), [search])
  const key = 'error' in parsed ? null : parsed.sessionKey
  const agreement = key?.keyAgreement
  const signature = useQuery({
    queryKey: [
      'setup-signature',
      key?.address,
      agreement?.pubkey,
      agreement?.pubkeysig,
    ],
    enabled: !!agreement,
    queryFn: () =>
      key && agreement ? verifyKeyAgreementKey(key.address, agreement) : false,
    staleTime: Infinity,
  })
  if (agreement && signature.isPending) {
    return (
      <p
        className="flex items-center gap-2 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner /> Checking the session key signature…
      </p>
    )
  }
  const request =
    agreement && !signature.data ? { error: 'bad-signature' as const } : parsed
  const requested = 'error' in request ? network : (request.network ?? network)

  if (!('error' in request) && requested === network) {
    return (
      <div className="@container">
        <div className="grid items-start gap-6 @4xl:grid-cols-[minmax(17rem,1fr)_2fr] @4xl:gap-10 @6xl:gap-16">
          <SetupSteps
            // A new link or wallet must not keep the previous one's baseline or Grant.
            key={`${network}:${address}:${JSON.stringify(search)}`}
            request={request}
          />
        </div>
      </div>
    )
  }

  return (
    <>
      <PageHeader title="Review setup" />
      {'error' in request ? (
        <>
          <BlockedStatusTool
            status={{
              linkError: SETUP_LINK_ERRORS[request.error],
              nextStep:
                'The setup link cannot be used. Ask the tool that made it for a new link, or call prepare_setup_request.',
            }}
          />
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>This setup link cannot be used</AlertTitle>
            <AlertDescription>
              {SETUP_LINK_ERRORS[request.error]} Nothing was changed. Ask the
              tool that sent it for a new link.
            </AlertDescription>
          </Alert>
        </>
      ) : (
        <>
          <BlockedStatusTool
            status={{
              requestedNetwork: requested,
              wrongNetwork: true,
              nextStep: `Ask the user to switch their wallet to ${NETWORK_LABELS[requested]} on this page.`,
            }}
          />
          <SwitchNetwork network={requested} />
        </>
      )}
    </>
  )
}
