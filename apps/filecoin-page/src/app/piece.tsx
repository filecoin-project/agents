/**
 * The screen of a piece that is on its way. A piece can only be checked as
 * a whole, so nothing of it is shown until the last byte has arrived and
 * the commitment matches. Until then the page says how far the download is.
 *
 * @module
 */

import { Spinner } from '@/components/ui/spinner'
import { formatBytes, shorten } from '@/lib/format'
import type { PieceStatus } from '../shared/protocol.ts'
import { mount, Page } from './ui.tsx'

/** What the screen says for each phase: a title, and what happens. */
function copy(status: PieceStatus): [title: string, detail: string] {
  if (status.phase === 'downloading')
    return [
      'Downloading the piece',
      `From ${new URL(status.provider).host}. It is checked against its PieceCID before any of it is shown.`,
    ]
  if (status.phase === 'checking')
    return [
      'Checking the piece',
      'This browser holds a copy. It is checked against its PieceCID again before it is shown.',
    ]
  return [
    'Finding a provider',
    'Asking which storage providers hold this piece.',
  ]
}

/**
 * The progress of a piece.
 *
 * @param props.piece - The PieceCID v2.
 * @param props.status - How far the service worker is.
 */
export function PieceProgress(props: { piece: string; status: PieceStatus }) {
  const { status } = props
  const [title, detail] = copy(status)
  const counted = status.phase === 'downloading' || status.phase === 'checking'
  const done = counted ? status.received : 0
  const size = counted ? status.size : 0
  const percent = size === 0 ? 0 : Math.min(100, (done / size) * 100)
  return (
    <div
      aria-live="polite"
      className="flex w-full max-w-md flex-col gap-5"
      data-piece={status.phase}
    >
      <div className="flex flex-col gap-1.5">
        <h1 className="flex items-center gap-2.5 text-lg font-medium">
          <Spinner className="size-4 text-muted-foreground" />
          {title}
        </h1>
        <p className="text-sm/6 text-pretty text-muted-foreground">{detail}</p>
      </div>
      <div className="flex flex-col gap-2">
        <div
          aria-label="Progress"
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={Math.round(percent)}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
        >
          <div
            className="h-full origin-left rounded-full bg-primary transition-transform duration-300 ease-out"
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        </div>
        <div className="flex justify-between gap-4 text-xs text-muted-foreground tabular-nums">
          <span className="truncate font-mono" title={props.piece}>
            {shorten(props.piece, 10)}
          </span>
          {counted && (
            <span className="shrink-0">
              {formatBytes(done)} of {formatBytes(size)}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Show the progress of this origin's piece as the whole page.
 *
 * @param piece - The PieceCID v2.
 * @param status - How far the service worker is.
 */
export function showPieceProgress(piece: string, status: PieceStatus): void {
  mount(
    <Page center>
      <PieceProgress piece={piece} status={status} />
    </Page>
  )
}
