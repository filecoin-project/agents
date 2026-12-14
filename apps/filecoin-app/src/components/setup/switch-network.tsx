import { ArrowLeftRightIcon } from 'lucide-react'
import { useSwitchChain } from 'wagmi'
import { useDashboard } from '@/components/dashboard-context'
import { NetworkDot } from '@/components/network-switcher'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { CHAINS, NETWORK_LABELS, type Network } from '@/lib/networks'

/**
 * Ask the user to switch the wallet to the network the request is for.
 *
 * @param props.network - Requested network.
 */
export function SwitchNetwork(props: { network: Network }) {
  const { network } = useDashboard()
  const { mutate: switchChain, isPending, isError } = useSwitchChain()
  return (
    <Alert>
      <ArrowLeftRightIcon />
      <AlertTitle>
        This request is for {NETWORK_LABELS[props.network]}
      </AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-3">
        Your wallet is on {NETWORK_LABELS[network]}. Switch networks to review
        this request.
        <Button
          disabled={isPending}
          onClick={() => switchChain({ chainId: CHAINS[props.network].id })}
          size="sm"
        >
          {isPending ? <Spinner /> : <NetworkDot network={props.network} />}
          Switch to {NETWORK_LABELS[props.network]}
        </Button>
        {isError ? (
          <span role="alert">
            Couldn’t switch networks. Select {NETWORK_LABELS[props.network]} in
            your wallet, then return here.
          </span>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
