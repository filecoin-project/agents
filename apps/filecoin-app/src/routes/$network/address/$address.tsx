import { useInfiniteQuery } from '@tanstack/react-query'
import { createFileRoute, notFound } from '@tanstack/react-router'
import { ExternalLinkIcon, TriangleAlertIcon } from 'lucide-react'
import { type FocusEvent, useMemo } from 'react'
import * as z from 'zod'
import {
  dataSetColumns,
  pieceWithDataSetColumns,
  providerColumns,
  railColumns,
  sessionKeyColumns,
} from '@/components/columns'
import { CopyButton } from '@/components/copy-button'
import { DataTable } from '@/components/data-table'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  dataSetsInfinite,
  piecesInfinite,
  providersInfinite,
  railsInfinite,
  sessionKeysInfinite,
} from '@/lib/api/queries'
import { addressUrl, type Network } from '@/lib/networks'
import { awaitOnServer } from '@/lib/server-prefetch'

const TAB_OPTIONS = [
  { value: 'data-sets', label: 'Data sets' },
  { value: 'payer', label: 'Rails as payer' },
  { value: 'payee', label: 'Rails as payee' },
  { value: 'operator', label: 'Rails as operator' },
  { value: 'pieces', label: 'Pieces' },
  { value: 'providers', label: 'Providers' },
  { value: 'session-keys', label: 'Session keys' },
] as const

const TABS = TAB_OPTIONS.map((option) => option.value)

/** Address page tab. */
type Tab = (typeof TABS)[number]

/**
 * filecoin-api query behind each single-query tab.
 *
 * @param network - Filecoin network.
 * @param address - Lowercase 0x address.
 */
function tabQueries(network: Network, address: string) {
  return {
    'data-sets': dataSetsInfinite(network, { payer: address }),
    payer: railsInfinite(network, { payer: address }),
    payee: railsInfinite(network, { payee: address }),
    operator: railsInfinite(network, { operator: address }),
    pieces: piecesInfinite(network, { payer: address }),
    'session-keys': sessionKeysInfinite(network, { rootAddress: address }),
  } satisfies Record<Exclude<Tab, 'providers'>, unknown>
}

/**
 * Keep keyboard-focused tabs visible within the scrolling list.
 * @see https://developer.mozilla.org/en-US/docs/Web/API/Element/scrollIntoView
 */
function revealFocusedTab(event: FocusEvent<HTMLElement>) {
  event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

export const Route = createFileRoute('/$network/address/$address')({
  params: {
    parse: (params) => ({ address: params.address.toLowerCase() }),
    stringify: (params) => ({ address: params.address }),
  },
  beforeLoad: ({ params }) => {
    if (!/^0x[0-9a-f]{40}$/.test(params.address)) {
      throw notFound()
    }
  },
  validateSearch: z.object({
    tab: z.enum(TABS).optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({ tab: search.tab ?? 'data-sets' }),
  // The tables render their own pending state; only the server waits.
  loader: ({ context: { queryClient }, params, deps }) => {
    const queries = tabQueries(params.network, params.address)
    // Narrowed per tab: a union of option types does not type-check.
    switch (deps.tab) {
      case 'data-sets':
        return awaitOnServer(
          queryClient.prefetchInfiniteQuery(queries['data-sets'])
        )
      case 'pieces':
        return awaitOnServer(queryClient.prefetchInfiniteQuery(queries.pieces))
      case 'providers':
        return awaitOnServer(
          Promise.all([
            queryClient.prefetchInfiniteQuery(
              providersInfinite(params.network, { payee: params.address })
            ),
            queryClient.prefetchInfiniteQuery(
              providersInfinite(params.network, { address: params.address })
            ),
          ]).then(() => undefined)
        )
      case 'session-keys':
        return awaitOnServer(
          queryClient.prefetchInfiniteQuery(queries['session-keys'])
        )
      default:
        return awaitOnServer(
          queryClient.prefetchInfiniteQuery(queries[deps.tab])
        )
    }
  },
  component: AddressPage,
})

/** Everything filecoin-api knows about an address, by role. */
function AddressPage() {
  const { network, address } = Route.useParams()
  const { tab = 'data-sets' } = Route.useSearch()
  const navigate = Route.useNavigate()
  const is = (name: Tab) => tab === name

  const queries = tabQueries(network, address)

  const dataSets = useInfiniteQuery({
    ...queries['data-sets'],
    enabled: is('data-sets'),
  })
  const payer = useInfiniteQuery({ ...queries.payer, enabled: is('payer') })
  const payee = useInfiniteQuery({ ...queries.payee, enabled: is('payee') })
  const operator = useInfiniteQuery({
    ...queries.operator,
    enabled: is('operator'),
  })
  const pieces = useInfiniteQuery({ ...queries.pieces, enabled: is('pieces') })
  const payeeProviders = useInfiniteQuery({
    ...providersInfinite(network, { payee: address }),
    enabled: is('providers'),
  })
  const workerProviders = useInfiniteQuery({
    ...providersInfinite(network, { address }),
    enabled: is('providers'),
  })
  // Merge and sort payee and worker matches newest first. Each query pages
  // independently (50 per page), so loading another page could insert rows
  // above earlier ones if one role exceeds 50 providers, which is rare in
  // practice.
  const providerRows = useMemo(() => {
    const byId = new Map<
      string,
      NonNullable<typeof payeeProviders.data>['pages'][number]['data'][number]
    >()
    for (const page of payeeProviders.data?.pages ?? []) {
      for (const provider of page.data) {
        byId.set(provider.providerId, provider)
      }
    }
    for (const page of workerProviders.data?.pages ?? []) {
      for (const provider of page.data) {
        byId.set(provider.providerId, provider)
      }
    }
    return [...byId.values()].sort((a, b) => {
      const diff = BigInt(b.providerId) - BigInt(a.providerId)
      return diff > 0n ? 1 : diff < 0n ? -1 : 0
    })
  }, [payeeProviders.data, workerProviders.data])
  const providerErrors = [
    payeeProviders.error &&
      `Payee lookup failed: ${payeeProviders.error.message}`,
    workerProviders.error &&
      `Worker lookup failed: ${workerProviders.error.message}`,
  ].filter((message): message is string => Boolean(message))
  const sessionKeys = useInfiniteQuery({
    ...queries['session-keys'],
    enabled: is('session-keys'),
  })

  const dataSetCols = useMemo(() => dataSetColumns(network), [network])
  const railCols = useMemo(() => railColumns(network), [network])
  const pieceCols = useMemo(() => pieceWithDataSetColumns(network), [network])
  const providerCols = useMemo(() => providerColumns(network), [network])
  const sessionKeyCols = useMemo(() => sessionKeyColumns(network), [network])

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        actions={
          <Button
            nativeButton={false}
            render={
              <a
                href={addressUrl(network, address)}
                rel="noreferrer"
                target="_blank"
              />
            }
            size="sm"
            variant="outline"
          >
            Block explorer
            <ExternalLinkIcon />
          </Button>
        }
        description="Data sets, rails, pieces, providers and session keys for this address."
        title={
          <span className="flex items-center gap-1">
            <span className="truncate font-mono text-base sm:text-xl">
              {address}
            </span>
            <CopyButton value={address} />
          </span>
        }
      />
      <Tabs
        className="min-w-0"
        onValueChange={(value) =>
          navigate({ search: { tab: value as Tab }, replace: true })
        }
        value={tab}
      >
        <div className="md:hidden">
          <Select
            items={TAB_OPTIONS}
            onValueChange={(value) => {
              if (value) {
                navigate({ search: { tab: value }, replace: true })
              }
            }}
            value={tab}
          >
            <SelectTrigger aria-label="Address activity" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              <SelectGroup>
                {TAB_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        <div className="hidden min-w-0 overflow-x-auto md:block">
          <TabsList
            aria-label="Address activity"
            className="w-max"
            onFocus={revealFocusedTab}
          >
            {TAB_OPTIONS.map((option) => (
              <TabsTrigger key={option.value} value={option.value}>
                {option.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="data-sets">
          <DataTable
            columns={dataSetCols}
            empty="No data sets owned by this address."
            query={dataSets}
          />
        </TabsContent>
        <TabsContent value="payer">
          <DataTable
            columns={railCols}
            empty="No rails paid by this address."
            query={payer}
          />
        </TabsContent>
        <TabsContent value="payee">
          <DataTable
            columns={railCols}
            empty="No rails paying this address."
            query={payee}
          />
        </TabsContent>
        <TabsContent value="operator">
          <DataTable
            columns={railCols}
            empty="No rails operated by this address."
            query={operator}
          />
        </TabsContent>
        <TabsContent value="pieces">
          <DataTable
            columns={pieceCols}
            empty="No pieces owned by this address."
            query={pieces}
          />
        </TabsContent>
        <TabsContent className="flex flex-col gap-3" value="providers">
          {providerErrors.length > 0 ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>
                {providerRows.length > 0
                  ? 'Provider list may be incomplete'
                  : 'Failed to load providers'}
              </AlertTitle>
              <AlertDescription>{providerErrors.join(' ')}</AlertDescription>
            </Alert>
          ) : null}
          <DataTable
            columns={providerCols}
            data={providerRows}
            empty={
              providerErrors.length > 0
                ? 'Could not load providers.'
                : 'No storage providers use this address as worker or payee.'
            }
            fetchingNextPage={
              payeeProviders.isFetchingNextPage ||
              workerProviders.isFetchingNextPage
            }
            hasNextPage={
              payeeProviders.hasNextPage || workerProviders.hasNextPage
            }
            loading={payeeProviders.isPending || workerProviders.isPending}
            onLoadMore={() => {
              if (payeeProviders.hasNextPage) {
                void payeeProviders.fetchNextPage()
              }
              if (workerProviders.hasNextPage) {
                void workerProviders.fetchNextPage()
              }
            }}
          />
        </TabsContent>
        <TabsContent value="session-keys">
          <DataTable
            columns={sessionKeyCols}
            empty="No session keys authorized by this address."
            query={sessionKeys}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}
