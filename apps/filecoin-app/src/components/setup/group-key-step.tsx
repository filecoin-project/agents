import {
  type GrantLinkRequest,
  issueGrant,
} from '@filecoin-project/encryption/grant'
import { chooseGroupKey } from '@filecoin-project/encryption/group-key'
import { useDataSets } from '@filoz/synapse-react'
import { CheckIcon, CopyIcon, KeyRoundIcon } from 'lucide-react'
import { useState } from 'react'
import { type Address, isAddressEqual } from 'viem'
import { useWalletClient } from 'wagmi'
import { useDashboard } from '@/components/dashboard-context'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { formatTimestamp } from '@/lib/format'
import {
  DEFAULT_DAYS,
  expiryFromDays,
  isValidDays,
  MAX_DAYS,
} from '@/lib/setup-request'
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
  issued: boolean
  onIssued: (delivery: string) => void
}) {
  const { address, chainId } = useDashboard()
  const { agreement, bearer, expires } = props
  const wallet = useWalletClient({ account: address, chainId })
  const sets = useDataSets({ address, chainId, includePieces: false })
  const [days, setDays] = useState(String(props.days ?? DEFAULT_DAYS))
  const [delegate, setDelegate] = useState(false)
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
      props.onIssued(text)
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
        props.issued
          ? { tone: 'done', label: 'Issued' }
          : pending
            ? { tone: 'waiting', label: 'Signing' }
            : {
                tone: 'todo',
                label: props.waiting ? 'Needs permissions' : 'Needs signature',
              }
      }
      title="Encryption Grant"
    >
      <div className="flex flex-col items-start gap-3 text-sm">
        <p className="wrap-anywhere">
          This Grant lets the session key read existing and future uploads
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
        {props.issued ? null : self ? (
          <p role="alert">
            The session key must be different from your wallet.
          </p>
        ) : (
          <>
            {props.waiting ? (
              <p>
                The Grant needs all requested session key permissions. Once
                active, the earliest expiry applies to the Grant.
              </p>
            ) : expires === null ? (
              <Field className="max-w-44 gap-2">
                <FieldLabel htmlFor="grant-days">
                  Grant expiry in days
                </FieldLabel>
                <Input
                  aria-describedby="grant-days-help"
                  aria-invalid={!isValidDays(days)}
                  disabled={pending}
                  id="grant-days"
                  inputMode="numeric"
                  onChange={(event) => setDays(event.target.value)}
                  value={days}
                />
                <p
                  className={
                    isValidDays(days) ? 'sr-only' : 'text-xs text-destructive'
                  }
                  id="grant-days-help"
                >
                  Enter 1 to {MAX_DAYS} days
                </p>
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
            <Button
              className="w-full"
              disabled={!ready}
              onClick={issue}
              size="lg"
            >
              {pending || sets.isFetching ? <Spinner /> : <KeyRoundIcon />}
              {pending ? 'Signing…' : 'Issue Grant'}
            </Button>
          </>
        )}
      </div>
    </SetupStep>
  )
}

/** Keep the one-time handoff visible even when the owner reviews another step. */
export function GrantDelivery({ delivery }: { delivery: string }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')

  /** Leave the full text available for manual copy if clipboard access fails. */
  async function copyGrant() {
    try {
      await navigator.clipboard.writeText(delivery)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }

  return (
    <Field className="gap-3">
      <FieldLabel htmlFor="grant-output">Your encryption Grant</FieldLabel>
      <Textarea
        className="max-h-28 font-mono text-xs break-all"
        id="grant-output"
        onFocus={(event) => event.currentTarget.select()}
        readOnly
        value={delivery}
      />
      <Button onClick={copyGrant} size="lg">
        {copy === 'copied' ? <CheckIcon /> : <CopyIcon />}
        {copy === 'copied' ? 'Grant copied' : 'Copy Grant'}
      </Button>
      <p className="text-sm text-muted-foreground" role="status">
        {copy === 'failed'
          ? 'Clipboard unavailable. Select the Grant above and copy it manually.'
          : 'Paste the Grant into your CLI. It disappears when you leave or reload this page.'}
      </p>
    </Field>
  )
}
