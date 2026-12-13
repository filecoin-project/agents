import {
  type GrantLinkRequest,
  issueGrant,
} from '@filecoin-project/encryption/grant'
import { chooseGroupKey } from '@filecoin-project/encryption/group-key'
import { useDataSets } from '@filoz/synapse-react'
import { useState } from 'react'
import { type Address, isAddressEqual } from 'viem'
import { useWalletClient } from 'wagmi'
import { CopyButton } from '@/components/copy-button'
import { useDashboard } from '@/components/dashboard-context'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { formatTimestamp } from '@/lib/format'
import { DEFAULT_DAYS, expiryFromDays, isValidDays } from '@/lib/setup-request'
import { SetupStep } from './setup-step'

/**
 * Issue a Keysmith Grant with the owner wallet. Keep the wrapped delivery
 * only in this request's UI, outside query caches, storage and WebMCP.
 * @see https://github.com/filecoin-project/agents/blob/main/docs/filecoin/encryption.md
 */
export function GroupKeyStep(props: {
  number: number
  bearer: Address
  agreement: GrantLinkRequest
  days: number | null
  expires: bigint | null
  waiting: boolean
  onIssued: () => void
}) {
  const { address, chainId } = useDashboard()
  const { agreement, bearer, expires } = props
  const wallet = useWalletClient({ account: address, chainId })
  const sets = useDataSets({ address, chainId, includePieces: false })
  const [days, setDays] = useState(String(props.days ?? DEFAULT_DAYS))
  const [delegate, setDelegate] = useState(false)
  const [delivery, setDelivery] = useState('')
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const self = isAddressEqual(address, bearer)
  const ready =
    !props.waiting &&
    !self &&
    !pending &&
    !!wallet.data &&
    !!sets.data &&
    !sets.isError &&
    !sets.isFetching &&
    (expires !== null || isValidDays(days))

  /** Bind every signature to the wallet and chain displayed for this request. */
  async function issue() {
    if (!ready || !wallet.data || !sets.data) return
    const client = wallet.data
    setPending(true)
    setFailed(false)
    try {
      const choice = chooseGroupKey(
        address,
        sets.data.filter((set) => set.live && set.metadata.migrate !== 'true')
      )
      const text = await issueGrant({
        ...choice,
        ...agreement,
        owner: {
          address,
          signTypedData: (args) =>
            client.signTypedData({ ...args, account: address }),
        },
        chainId,
        bearer,
        maxDepth: delegate ? agreement.maxDepth : 0,
        expires: expires ?? expiryFromDays(Number(days)),
      })
      setDelivery(text)
      props.onIssued()
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <SetupStep
      description="Your wallet signs messages off chain. Revoking the session key or letting the Grant expire cannot take back keys the recipient has already opened."
      number={props.number}
      status={
        delivery
          ? { tone: 'done', label: 'Issued' }
          : { tone: 'todo', label: 'Not issued' }
      }
      title="Issue an encryption Grant"
    >
      <div className="flex flex-col items-start gap-3 text-sm">
        <p className="break-all">
          This Grant lets <span className="font-mono">{bearer}</span> read
          existing and future uploads
          {agreement.group ? (
            <>
              {' '}
              in <strong>{agreement.group}</strong> and its subgroups
            </>
          ) : (
            <strong> in every group under this group key</strong>
          )}
          .
        </p>
        {delivery ? (
          <Field>
            <div className="flex items-center gap-2">
              <FieldLabel htmlFor="grant-output">
                Copy this Grant into your CLI before leaving this page.
              </FieldLabel>
              <CopyButton label="Copy Grant" value={delivery} />
            </div>
            <Textarea
              className="max-h-28 font-mono"
              id="grant-output"
              readOnly
              value={delivery}
            />
          </Field>
        ) : self ? (
          <p role="alert">
            The session key must be different from your wallet.
          </p>
        ) : (
          <>
            {props.waiting ? (
              <p>
                Waiting for the requested permissions and their expiry on chain.
              </p>
            ) : expires === null ? (
              <Field>
                <FieldLabel htmlFor="grant-days">
                  Grant expiry in days
                </FieldLabel>
                <Input
                  aria-invalid={!isValidDays(days)}
                  disabled={pending}
                  id="grant-days"
                  inputMode="numeric"
                  onChange={(event) => setDays(event.target.value)}
                  value={days}
                />
              </Field>
            ) : (
              <p>Expires with the session key on {formatTimestamp(expires)}.</p>
            )}
            {agreement.maxDepth > 0 ? (
              <Field orientation="horizontal">
                <Checkbox
                  checked={delegate}
                  disabled={pending}
                  id="delegate-grant"
                  onCheckedChange={setDelegate}
                />
                <FieldLabel htmlFor="delegate-grant">
                  Allow up to {agreement.maxDepth} further levels of delegation
                </FieldLabel>
              </Field>
            ) : null}
            {sets.isError ? (
              <Button onClick={() => void sets.refetch()} variant="outline">
                Retry reading data sets
              </Button>
            ) : null}
            {wallet.isError ? (
              <p role="alert">Reconnect the owner wallet to sign.</p>
            ) : null}
            {failed ? (
              <p role="alert">
                Could not issue the Grant. Check the wallet signatures and the
                encryption settings of your data sets.
              </p>
            ) : null}
            <Button disabled={!ready} onClick={issue}>
              {pending || sets.isFetching ? <Spinner /> : null}
              Issue Grant
            </Button>
          </>
        )}
      </div>
    </SetupStep>
  )
}
