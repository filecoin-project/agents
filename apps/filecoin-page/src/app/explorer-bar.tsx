/**
 * Navigation and download bar chrome for the file browser: breadcrumbs,
 * viewer toolbar, and file/piece download controls.
 *
 * @module
 */

import { ChevronDown, Download, File as FileIcon, Package } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { formatBytes, shorten } from '@/lib/format'
import { cn } from '@/lib/utils'
import { PIECE_RAW_PATH } from '../shared/protocol.ts'
import type { PieceOrigin, Source } from './source.ts'
import { DownloadButton, downloadUrl } from './views/shared.tsx'

/**
 * The bar above a viewer: what is open on the left, what can be done with it
 * on the right.
 *
 * @param props.name - The open file or folder name.
 * @param props.meta - Short facts such as size and media type.
 */
export function Toolbar(props: {
  name: string
  meta: readonly string[]
  children?: ReactNode
}) {
  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
      <strong
        className="min-w-0 truncate text-sm font-medium"
        title={props.name}
      >
        {props.name}
      </strong>
      {props.meta.map((text, index) => (
        <span
          className={cn(
            'shrink-0 text-xs text-muted-foreground tabular-nums',
            // A phone has room for the first fact only.
            index > 0 && 'max-sm:hidden'
          )}
          key={text}
        >
          {text}
        </span>
      ))}
      <span className="flex-1" />
      {props.children}
    </div>
  )
}

/**
 * The path as links, the root first. On a narrow window the middle of a long
 * path folds away.
 *
 * @param props.source - The content source.
 * @param props.path - The decoded path segments currently open.
 * @param props.wide - Whether the viewport is wide enough to show more segments.
 * @param props.onOpen - Called when a breadcrumb segment is selected.
 */
export function Crumbs(props: {
  source: Source
  path: readonly string[]
  wide: boolean
  onOpen: (path: readonly string[]) => void
}) {
  const { source, path, wide } = props
  const link = (
    target: readonly string[],
    label: ReactNode,
    title?: string
  ) => (
    <BreadcrumbLink
      href="#"
      onClick={(event) => {
        event.preventDefault()
        props.onOpen(target)
      }}
      title={title}
    >
      {label}
    </BreadcrumbLink>
  )
  const root = (
    <span
      className={cn(
        'whitespace-nowrap',
        !source.encrypted && 'font-mono text-[13px]'
      )}
    >
      {shorten(source.title, wide ? 8 : 5)}
    </span>
  )
  // The segments shown: all of them, or the last ones. A wide header marks the hidden ones with an ellipsis.
  const keep = wide ? 3 : 1
  const hidden = Math.max(0, path.length - keep)
  return (
    <Breadcrumb aria-label="Path" className="min-w-0">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="shrink-0">
          {path.length === 0 ? (
            <BreadcrumbPage>{root}</BreadcrumbPage>
          ) : (
            link(
              [],
              root,
              source.encrypted
                ? source.title
                : source.title === source.cid
                  ? source.cid
                  : `${source.title} (${source.cid})`
            )
          )}
        </BreadcrumbItem>
        {/* A narrow header has no room for the ellipsis beside the root and the open file. The tree lists what it stands for. */}
        {hidden > 0 && wide && (
          <>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbEllipsis />
            </BreadcrumbItem>
          </>
        )}
        {path.slice(hidden).map((segment, offset) => {
          const index = hidden + offset
          return (
            <Fragment key={path.slice(0, index + 1).join('/')}>
              <BreadcrumbSeparator />
              <BreadcrumbItem
                className={index === path.length - 1 ? 'min-w-10' : 'min-w-0'}
              >
                {index === path.length - 1 ? (
                  <BreadcrumbPage className="truncate">
                    {segment}
                  </BreadcrumbPage>
                ) : (
                  link(
                    path.slice(0, index + 1),
                    <span className="block max-w-40 truncate">{segment}</span>
                  )
                )}
              </BreadcrumbItem>
            </Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

/**
 * A link that saves the checked piece of this origin, as the CAR it is. A
 * folder has no file to save, so the piece is its one download.
 *
 * @param props.piece - The verified piece metadata.
 */
export function PieceDownload(props: { piece: PieceOrigin }) {
  return (
    <Button
      data-download-piece
      nativeButton={false}
      render={<a href={PIECE_RAW_PATH} />}
      size="sm"
      variant="outline"
    >
      <Download data-icon="inline-start" />
      <span className="max-sm:sr-only">
        Download piece, {formatBytes(props.piece.size)}
      </span>
    </Button>
  )
}

/**
 * The downloads of a file. A file has one, a button. A file inside a CAR
 * piece has two: the button saves the file, and a menu beside it also
 * offers the whole checked piece.
 *
 * @param props.name - The name the file is saved under.
 * @param props.size - The file's size in bytes.
 * @param props.url - The URL that serves the file's bytes.
 * @param props.piece - The piece the file is inside, when the piece is more than this file.
 */
export function Downloads(props: {
  name: string
  size: number
  url: string
  piece: PieceOrigin | undefined
}) {
  const { name, size, url, piece } = props
  const file = (
    <DownloadButton compact name={name} size="sm" url={url} variant="outline" />
  )
  if (piece == null) return file
  return (
    <ButtonGroup>
      {file}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label="More downloads"
              data-download-menu
              size="icon-sm"
              variant="outline"
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-64">
          <DropdownMenuItem render={<a href={downloadUrl(url, name)} />}>
            <FileIcon />
            <span className="flex flex-col">
              This file
              <span className="font-normal text-muted-foreground text-xs">
                {formatBytes(size)}
              </span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-download-piece
            render={<a href={PIECE_RAW_PATH} />}
          >
            <Package />
            <span className="flex flex-col">
              The whole piece
              <span className="font-normal text-muted-foreground text-xs">
                CAR, {formatBytes(piece.size)}, checked against its PieceCID
              </span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  )
}
