import { Download, File as FileIcon, Minus, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Spinner } from '@/components/ui/spinner'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { formatBytes } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { Stat } from '../../shared/protocol.ts'
import { ErrorNotice } from '../error.tsx'
import type { Source } from '../source.ts'

/** What a viewer gets. */
export interface ViewProps {
  source: Source
  path: readonly string[]
  stat: Stat
  /** The file's name, as shown. A root without a name shows its CID, shortened. */
  name: string
  /** The name the file is saved under, when it is not the name shown. */
  saveAs?: string
  /** The URL that serves the file's bytes. */
  url: string
}

/** The largest file the code and Markdown viewers load. A larger file is offered as a download. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024

/**
 * Build the service-worker download URL for a file. Uses query parameters
 * instead of the `download` attribute so the request reaches the service
 * worker rather than the server shell.
 *
 * @see https://specs.ipfs.tech/http-gateways/path-gateway/#download-request-query-parameter
 * @param url - The URL that serves the file's bytes.
 * @param name - The name the file is saved under.
 */
export const downloadUrl = (url: string, name: string): string =>
  `${url}${url.includes('?') ? '&' : '?'}download=true&filename=${encodeURIComponent(name)}`

/**
 * A link that downloads a file, drawn as a button. The link has no
 * `download` attribute: Chromium sends such a request past the service
 * worker, and the server answers it with the shell. A plain navigation
 * reaches the worker, `?download=true` asks it for the bytes instead of the
 * viewer, and its `Content-Disposition: attachment` makes the browser save
 * them under `?filename=`.
 *
 * @see https://specs.ipfs.tech/http-gateways/path-gateway/#download-request-query-parameter
 *
 * @param props.url - The URL that serves the file's bytes.
 * @param props.name - The name the file is saved under.
 */
export function DownloadButton(props: {
  url: string
  name: string
  variant?: 'default' | 'outline'
  size?: 'default' | 'sm'
  /** Show only the icon on a phone, where a toolbar has no room for the word. */
  compact?: boolean
}) {
  return (
    <Button
      nativeButton={false}
      render={<a href={downloadUrl(props.url, props.name)} />}
      size={props.size ?? 'default'}
      variant={props.variant ?? 'default'}
    >
      <Download data-icon="inline-start" />
      <span className={cn(props.compact === true && 'max-sm:sr-only')}>
        Download
      </span>
    </Button>
  )
}

/**
 * What the pane shows for a file with no viewer: what it is, and a way to
 * get it.
 *
 * @param props.title - The file's name, or what could not be shown.
 * @param props.children - One line of detail.
 */
export function NoPreview(
  props: Pick<ViewProps, 'url' | 'name'> & {
    title: string
    children?: ReactNode
  }
) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileIcon />
        </EmptyMedia>
        <EmptyTitle className="max-w-full truncate">{props.title}</EmptyTitle>
        <EmptyDescription>{props.children}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <DownloadButton name={props.name} url={props.url} />
      </EmptyContent>
    </Empty>
  )
}

/**
 * A spinner in the middle of the pane, shown only when loading takes long
 * enough to notice. A viewer that is ready in 300 ms never flashes one.
 */
export function Loading() {
  return (
    <div className="grid h-full place-items-center opacity-0 animate-in fade-in fill-mode-forwards delay-300 duration-200">
      <Spinner className="size-5 text-muted-foreground" />
    </div>
  )
}

/**
 * Load a file as text and hand it to a viewer. A file over
 * {@link MAX_TEXT_BYTES} is not loaded: the pane offers it as a download.
 *
 * @param props.children - Draws the text.
 */
export function TextFile(
  props: ViewProps & { children: (text: string) => ReactNode }
) {
  const { url, stat, name, saveAs } = props
  const tooLarge = stat.size > MAX_TEXT_BYTES
  const [state, setState] = useState<{ text?: string; error?: unknown }>({})
  useEffect(() => {
    if (tooLarge) return
    const abort = new AbortController()
    fetch(url, { signal: abort.signal })
      .then(async (response) => {
        const text = await response.text()
        if (!response.ok) throw new Error(text || 'The file could not be read')
        setState({ text })
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setState({ error })
      })
    return () => abort.abort()
  }, [url, tooLarge])
  if (tooLarge)
    return (
      <NoPreview name={saveAs ?? name} title={name} url={url}>
        {formatBytes(stat.size)} is too large to show as text.
      </NoPreview>
    )
  if (state.error != null) return <ErrorNotice error={state.error} />
  if (state.text == null) return <Loading />
  return props.children(state.text)
}

/**
 * The controls that float over an image or a PDF: zoom out, the zoom level,
 * zoom in, and whatever the viewer adds.
 *
 * @param props.label - The zoom level, such as `125%`.
 * @param props.children - More controls, after the zoom buttons.
 */
export function ZoomControls(props: {
  label: string
  onZoomOut: () => void
  onZoomIn: () => void
  children?: ReactNode
}) {
  return (
    <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border bg-popover/85 p-1 text-popover-foreground shadow-lg shadow-black/5 backdrop-blur-md">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              aria-label="Zoom out"
              onClick={props.onZoomOut}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <Minus />
        </TooltipTrigger>
        <TooltipContent>Zoom out</TooltipContent>
      </Tooltip>
      <span className="zoom-label min-w-12 px-1 text-center text-xs text-muted-foreground tabular-nums">
        {props.label}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              aria-label="Zoom in"
              onClick={props.onZoomIn}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <Plus />
        </TooltipTrigger>
        <TooltipContent>Zoom in</TooltipContent>
      </Tooltip>
      {props.children}
    </div>
  )
}
