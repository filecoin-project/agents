/**
 * Error screens. Each retrieval code gets a title that says what happened
 * and a line that says what to do next.
 *
 * @module
 */

import {
  ArrowLeft,
  CircleAlert,
  ExternalLink,
  FolderOpen,
  RotateCw,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { RESERVED_PREFIX } from '../shared/address.ts'
import { BROWSE_PREFIX } from '../shared/protocol.ts'
import { mount, Page } from './ui.tsx'

/** A title and a next step for each error code, shared with the help page. */
export const ERROR_COPY = {
  'no-providers': [
    'No provider found',
    'No storage provider that a browser can reach lists this CID. This gateway fetches over HTTPS, so content held only by IPFS peers does not load here. Content stored a moment ago can take a minute to appear.',
  ],
  unavailable: [
    'Providers did not answer',
    'Providers list this content, but none returned it. Try again in a moment.',
  ],
  'not-found': [
    'Nothing at this path',
    'The CID is stored, but it has no file or folder here.',
  ],
  'bad-block': [
    'Content failed verification',
    'Every provider returned bytes that do not match the CID, so nothing was shown.',
  ],
  'no-dnslink': [
    'No DNSLink record',
    'This name has no DNSLink record that points at a CID.',
  ],
  unsupported: [
    'Format not supported',
    'This content uses a format this gateway cannot read.',
  ],
  'no-service-worker': ['Service worker unavailable', ''],
  'no-piece': [
    'No provider has this piece',
    'Neither the Filecoin index nor IPNI lists a storage provider for this PieceCID. A piece stored a moment ago can take a minute to appear, and a link can name its provider with ?provider=.',
  ],
  'bad-piece': [
    'Piece failed verification',
    'Every provider returned bytes that do not match the PieceCID, so nothing was shown.',
  ],
  'too-large': [
    'Piece too large to verify here',
    'This gateway downloads and checks pieces up to 2 GiB. A larger piece is only available straight from its provider, and nothing checks those bytes.',
  ],
  'no-space': [
    'Not enough room in this browser',
    'A piece is kept in the browser while it is checked, and this one does not fit in the space the browser allows. The provider can send it directly, and nothing checks those bytes.',
  ],
  'legacy-piece': ['PieceCID v1 not supported', ''],
  'bad-piece-address': ['Not a PieceCID v2', ''],
  'bad-cid-address': ['Not a CID', ''],
  'bad-redirects': ['This site has a broken _redirects file', ''],
} as const satisfies Record<string, readonly [title: string, next: string]>

/** Every error code that has dedicated copy. */
export type ErrorCopyCode = keyof typeof ERROR_COPY

/** The errors that say the address itself is wrong, which a retry cannot fix. */
const ADDRESS_ERRORS = new Set([
  'legacy-piece',
  'bad-piece-address',
  'bad-cid-address',
])

/**
 * An error in place of content, with a retry button, or a link to the
 * address box or to the root when a retry cannot help. An error that carries
 * a provider's own link to a piece also offers that link, marked as not
 * verified.
 *
 * @param props.error - The error. An object with `code` and `message` picks its own copy.
 */
export function ErrorNotice(props: { error: unknown }) {
  const { error } = props
  const code = (error as { code?: unknown } | null)?.code
  const direct = (error as { direct?: unknown } | null)?.direct
  const message =
    error instanceof Error ? error.message : 'Something went wrong'
  const [title, next] = (typeof code === 'string' && code in ERROR_COPY
    ? ERROR_COPY[code as ErrorCopyCode]
    : undefined) ?? ['Something went wrong', message]
  const { pathname } = location
  const browsing =
    pathname === BROWSE_PREFIX || pathname.startsWith(`${BROWSE_PREFIX}/`)
  /**
   * Where the root of this content is: the file browser's own root for a path
   * under it, and `/` otherwise. A share has none, because its root is behind
   * a key that `/` does not carry.
   */
  const rootHref = browsing
    ? pathname.length > BROWSE_PREFIX.length + 1
      ? `${BROWSE_PREFIX}/`
      : undefined
    : pathname === '/' || pathname.startsWith(RESERVED_PREFIX)
      ? undefined
      : '/'
  return (
    <Empty role="alert">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleAlert />
        </EmptyMedia>
        <EmptyTitle>
          <h1>{title}</h1>
        </EmptyTitle>
        <EmptyDescription>{next === '' ? message : next}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {typeof direct === 'string' && /^https?:\/\//.test(direct) ? (
          <Button
            nativeButton={false}
            render={<a href={direct} rel="noreferrer" />}
            variant="outline"
          >
            <ExternalLink data-icon="inline-start" />
            Open from the provider, not verified
          </Button>
        ) : typeof code === 'string' && ADDRESS_ERRORS.has(code) ? (
          // A reload asks for the same address again, so the way on is the address box.
          <Button
            nativeButton={false}
            render={<a href="/" />}
            variant="outline"
          >
            <ArrowLeft data-icon="inline-start" />
            Open another address
          </Button>
        ) : rootHref != null &&
          (code === 'not-found' || code === 'bad-redirects') ? (
          // The content is there and this path is not, so the way on is the root.
          <Button
            nativeButton={false}
            render={<a href={rootHref} />}
            variant="outline"
          >
            <FolderOpen data-icon="inline-start" />
            Open the root
          </Button>
        ) : (
          <Button onClick={() => location.reload()} variant="outline">
            <RotateCw data-icon="inline-start" />
            Try again
          </Button>
        )}
      </EmptyContent>
    </Empty>
  )
}

/**
 * Show an error as the whole page.
 *
 * @param error - The error.
 */
export function showError(error: unknown): void {
  mount(
    <Page center>
      <ErrorNotice error={error} />
    </Page>
  )
}
