import type { Expirations } from '@filoz/synapse-core/session-key'
import { ShieldCheckIcon, TriangleAlertIcon } from 'lucide-react'
import { useState } from 'react'
import { isAddressEqual } from 'viem'
import { useDashboard } from '@/components/dashboard-context'
import { txToasts } from '@/components/tx-toast'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useSessionKeyExpirations, useSessionKeyLogin } from '@/hooks-synapse'
import { formatTimestamp } from '@/lib/format'
import {
  DEFAULT_DAYS,
  DEFAULT_NAME,
  expiryFromDays,
  isValidDays,
  MAX_DAYS,
  MAX_NAME_LENGTH,
  SCOPE_PERMISSIONS,
  type ScopeId,
  type SessionKeyRequest,
} from '@/lib/setup-request'
import {
  AUTHORIZED_POLL_MS,
  type KeyGrant,
  keyGrant,
  SETUP_POLL_MS,
} from '@/lib/setup-status'
import { SetupStep, type StepTone } from './setup-step'

/** What the requested permissions let the tool do. */
const SCOPE_LABEL: Record<ScopeId, string> = {
  createDataSet: 'Create data sets billed to your wallet',
  addPieces: 'Add pieces to your data sets',
  schedulePieceRemovals: 'Schedule pieces for removal',
  terminateService: 'Terminate storage for your data sets',
}

/** Current Unix time in seconds. */
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000))

/**
 * The registry's live answer for each scope the request names, polled so a
 * grant sent from elsewhere shows up too. The wallet's own address is never
 * read: it can never be its own session key.
 *
 * @param request - The requested session key, or `null`.
 */
export function useKeyGrant(request: SessionKeyRequest | null): {
  grant: KeyGrant
  expirations: ReturnType<typeof useSessionKeyExpirations>
} {
  const { address } = useDashboard()
  const isSelf = request !== null && isAddressEqual(request.address, address)
  const scopes = request?.scopes ?? []
  const expirations = useSessionKeyExpirations({
    address,
    sessionKeyAddress: request && !isSelf ? request.address : undefined,
    query: {
      refetchInterval: (query) =>
        keyGrant(scopes, query.state.data, nowSeconds()).state === 'authorized'
          ? AUTHORIZED_POLL_MS
          : SETUP_POLL_MS,
    },
  })
  if (!request || isSelf) return { grant: { state: 'none' }, expirations }
  // A failed refetch keeps the last answer; only a read that never answered is unreadable.
  if (expirations.data === undefined && expirations.isError) {
    return { grant: { state: 'unreadable' }, expirations }
  }
  return {
    grant: keyGrant(request.scopes, expirations.data, nowSeconds()),
    expirations,
  }
}

/**
 * Status label for a {@link KeyGrant}.
 *
 * @param grant - {@link KeyGrant}
 */
function grantStatus(grant: KeyGrant): { tone: StepTone; label: string } {
  switch (grant.state) {
    case 'loading':
      return { tone: 'waiting', label: 'Checking' }
    case 'unreadable':
      return { tone: 'problem', label: 'Status unavailable' }
    case 'none':
      return { tone: 'todo', label: 'Needs authorization' }
    case 'partial':
      return { tone: 'problem', label: 'Partly authorized' }
    case 'authorized':
      return {
        tone: 'done',
        label: 'Authorized',
      }
  }
}

/**
 * Review and authorize the session key the request names. The form starts
 * from the link's name, scopes and days, and the owner can change the name
 * and expiry or drop scopes, but never grant a scope the link did not ask
 * for. Once every scope is live, the step shows the grant instead.
 *
 * @param props.number - Step number.
 * @param props.request - The requested session key.
 * @param props.grant - {@link KeyGrant} from {@link useKeyGrant}.
 * @param props.expiries - Live expiry of each permission, from {@link useKeyGrant}.
 */
export function SessionKeyStep(props: {
  number: number
  request: SessionKeyRequest
  grant: KeyGrant
  expiries: Partial<Expirations> | undefined
}) {
  const { address, network } = useDashboard()
  const { request, grant, expiries } = props
  const [name, setName] = useState(request.name ?? DEFAULT_NAME)
  const [scopes, setScopes] = useState<ScopeId[]>(request.scopes)
  const [days, setDays] = useState(String(request.days ?? DEFAULT_DAYS))
  const login = useSessionKeyLogin(txToasts(network, 'Authorize session key'))
  const isSelf = isAddressEqual(request.address, address)
  const now = nowSeconds()
  const validName = name.trim().length > 0 && name.length <= MAX_NAME_LENGTH
  const canSubmit =
    !isSelf &&
    validName &&
    isValidDays(days) &&
    scopes.length > 0 &&
    !login.isPending

  return (
    <SetupStep
      description="This key can use your Filecoin Pay deposit for storage fees and lockups. It cannot transfer or withdraw funds. You can revoke access from Session keys."
      number={props.number}
      status={
        login.isPending
          ? { tone: 'waiting', label: 'Authorizing' }
          : grantStatus(grant)
      }
      title="Session key access"
    >
      {isSelf ? (
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertTitle>This is your wallet address</AlertTitle>
          <AlertDescription>
            A session key must be a separate address. Ask the tool for a new
            key.
          </AlertDescription>
        </Alert>
      ) : grant.state === 'authorized' ? (
        <div className="space-y-2 text-sm">
          <p>Authorized until {formatTimestamp(grant.expiresAt)}</p>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            {request.scopes.map((scope) => (
              <li key={scope}>{SCOPE_LABEL[scope]}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-start gap-3">
            <Field className="gap-2">
              <FieldLabel htmlFor="setup-name">Key name</FieldLabel>
              <Input
                aria-describedby="setup-name-help"
                aria-invalid={!validName}
                disabled={login.isPending}
                id="setup-name"
                maxLength={MAX_NAME_LENGTH}
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
              <p
                className={
                  validName
                    ? 'text-xs text-muted-foreground'
                    : 'text-xs text-destructive'
                }
                id="setup-name-help"
              >
                {validName ? 'Public on chain' : 'Enter a name'}
              </p>
            </Field>
            <Field className="gap-2">
              <FieldLabel htmlFor="setup-days">Expires in</FieldLabel>
              <div className="relative">
                <Input
                  aria-describedby="setup-days-help"
                  aria-invalid={!isValidDays(days)}
                  aria-label="Expires in days"
                  className="pr-12 tabular-nums"
                  disabled={login.isPending}
                  id="setup-days"
                  inputMode="numeric"
                  onChange={(event) => setDays(event.target.value)}
                  value={days}
                />
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground"
                >
                  {Number(days) === 1 ? 'day' : 'days'}
                </span>
              </div>
              <p
                className={
                  isValidDays(days) ? 'sr-only' : 'text-xs text-destructive'
                }
                id="setup-days-help"
              >
                Enter 1 to {MAX_DAYS} days
              </p>
            </Field>
          </div>
          <fieldset className="min-w-0">
            <legend className="mb-1 text-sm font-medium">
              Requested permissions
            </legend>
            {request.scopes.map((scope) => {
              const expiry = expiries?.[SCOPE_PERMISSIONS[scope]] ?? 0n
              return (
                <div className="flex items-center gap-3 border-b" key={scope}>
                  <Checkbox
                    checked={scopes.includes(scope)}
                    disabled={login.isPending}
                    id={`setup-scope-${scope}`}
                    onCheckedChange={(checked) =>
                      setScopes((prev) =>
                        request.scopes.filter((id) =>
                          id === scope ? checked : prev.includes(id)
                        )
                      )
                    }
                  />
                  <FieldLabel
                    className="min-h-11 flex-1 cursor-pointer flex-wrap gap-x-2 gap-y-1 py-2 font-normal"
                    htmlFor={`setup-scope-${scope}`}
                  >
                    {SCOPE_LABEL[scope]}
                    {expiry > now ? (
                      <span className="text-xs text-green-700 dark:text-success">
                        Active until {formatTimestamp(expiry)}
                      </span>
                    ) : null}
                  </FieldLabel>
                </div>
              )
            })}
            <div aria-live="polite">
              {scopes.length < request.scopes.length ? (
                <p className="mt-2 text-sm text-amber-700 dark:text-warning">
                  {scopes.length === 0
                    ? 'Select at least one permission to authorize this key.'
                    : 'Setup stays incomplete until the key has every requested permission.'}
                </p>
              ) : null}
            </div>
          </fieldset>
          <Button
            disabled={!canSubmit || grant.state === 'loading'}
            onClick={() =>
              login.mutate({
                address: request.address,
                permissions: scopes.map((scope) => SCOPE_PERMISSIONS[scope]),
                expiresAt: expiryFromDays(Number(days)),
                origin: name.trim(),
              })
            }
            size="lg"
          >
            {login.isPending ? <Spinner /> : <ShieldCheckIcon />}
            {login.isPending
              ? 'Authorizing…'
              : grant.state === 'partial'
                ? 'Update permissions'
                : 'Authorize session key'}
          </Button>
        </div>
      )}
    </SetupStep>
  )
}
