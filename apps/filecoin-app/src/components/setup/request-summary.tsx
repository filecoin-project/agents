import {
  CircleCheckIcon,
  KeyRoundIcon,
  TriangleAlertIcon,
  WalletIcon,
} from 'lucide-react'
import { CopyButton } from '@/components/copy-button'
import { useDashboard } from '@/components/dashboard-context'
import { NetworkDot } from '@/components/network-switcher'
import { shortHex } from '@/lib/format'
import { NETWORK_LABELS } from '@/lib/networks'
import type { SetupRequest } from '@/lib/setup-request'

/** Keep the owner and the exact recipient in view throughout the review. */
export function RequestSummary({
  request,
  complete,
}: {
  request: SetupRequest
  complete: boolean
}) {
  const { address, network } = useDashboard()
  const key = request.sessionKey
  return (
    <div className="flex min-w-0 flex-col gap-5 @4xl:sticky @4xl:top-22 @4xl:gap-7">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
        Review setup
      </h1>
      <dl className="flex flex-col gap-5 text-sm">
        <div className="relative flex items-center gap-3">
          {key ? (
            <span
              aria-hidden
              className="absolute top-[calc(50%+1.25rem)] -bottom-5 left-5 border-l border-dashed border-muted-foreground/60"
            />
          ) : null}
          <dt className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-full bg-muted">
              <WalletIcon className="size-5" />
            </span>
            <span className="sr-only">Your wallet</span>
          </dt>
          <dd className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1 font-mono font-medium">
              {shortHex(address)}
              <CopyButton label="Copy wallet address" value={address} />
            </span>
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <NetworkDot network={network} />
              {NETWORK_LABELS[network]}
            </span>
          </dd>
        </div>
        {key ? (
          <div className="relative pl-13">
            <dt className="flex items-center font-medium">
              <span className="absolute top-0 left-0 grid size-10 place-items-center rounded-full bg-primary/10 text-primary">
                <KeyRoundIcon className="size-5" />
              </span>
              <span className="flex items-center gap-1">
                Session key
                <CopyButton
                  label="Copy session key address"
                  value={key.address}
                />
              </span>
            </dt>
            <dd className="mt-1 font-mono text-sm leading-relaxed text-balance break-all select-all">
              {key.address}
            </dd>
          </div>
        ) : null}
        {request.balance || request.deposit ? (
          <div className="flex flex-wrap justify-between gap-2 border-t pt-4">
            <dt className="text-muted-foreground">
              {request.balance ? 'Target balance' : 'Requested deposit'}
            </dt>
            <dd className="font-medium tabular-nums break-all">
              {request.balance ?? request.deposit} USDFC
            </dd>
          </div>
        ) : null}
      </dl>
      <div aria-live="polite">
        {complete ? (
          <div className="flex items-start gap-2.5 text-sm motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150">
            <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-green-700 dark:text-success" />
            <div className="space-y-1">
              <p className="font-medium">Setup complete</p>
              <p className="text-pretty text-muted-foreground">
                {key?.keyAgreement
                  ? 'Return to your CLI with the Grant from this page.'
                  : 'Return to your tool. If the command stopped waiting, run it again.'}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2.5 text-sm">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-warning" />
            <div className="space-y-1">
              <p className="font-medium">Only approve requests you started</p>
              <p className="text-pretty text-muted-foreground">
                {key
                  ? 'Check that this address matches the key you created on your device. Anyone can send a setup link.'
                  : 'Check the wallet and network before signing. Anyone can send a setup link.'}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
