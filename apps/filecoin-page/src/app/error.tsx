/**
 * Error screens. Each retrieval code gets a title that says what happened
 * and a line that says what to do next.
 *
 * @module
 */

import { CircleAlert, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { mount, Page } from './ui.tsx'

/** A title and a next step for each code. */
const COPY: Record<string, [title: string, next: string]> = {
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
}

/**
 * An error in place of content, with a retry button.
 *
 * @param props.error - The error. An object with `code` and `message` picks its own copy.
 */
export function ErrorNotice(props: { error: unknown }) {
  const { error } = props
  const code = (error as { code?: unknown } | null)?.code
  const message =
    error instanceof Error ? error.message : 'Something went wrong'
  const [title, next] = (typeof code === 'string' ? COPY[code] : undefined) ?? [
    'Something went wrong',
    message,
  ]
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
        <Button onClick={() => location.reload()} variant="outline">
          <RotateCw data-icon="inline-start" />
          Try again
        </Button>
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
