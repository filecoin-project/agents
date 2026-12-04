/**
 * The file browser: a tree of the root on the left and a viewer on the
 * right. Stored content and decrypted shares both open here, through a
 * {@link Source}.
 *
 * @module
 */

import {
  Check,
  ChevronDown,
  CircleQuestionMark,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  LockKeyhole,
  Package,
  PanelLeft,
  ShieldCheck,
} from 'lucide-react'
import { CID } from 'multiformats/cid'
import {
  Component,
  type ComponentType,
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Logo } from '@/components/logo'
import { Badge } from '@/components/ui/badge'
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { formatBytes, shorten } from '@/lib/format'
import { cn } from '@/lib/utils'
import { contentUrl, parseSiteHost } from '../shared/address.ts'
import { type ViewerKind, viewerKind } from '../shared/media.ts'
import { PIECE_RAW_PATH, type Stat } from '../shared/protocol.ts'
import { ErrorNotice } from './error.tsx'
import type { PieceOrigin, Source } from './source.ts'
import { AppError, listProviders } from './sw-client.ts'
import { helpUrl, homeUrl, mount } from './ui.tsx'
import { DownloadButton, Loading, type ViewProps } from './views/shared.tsx'

/** The modes a file opens in, first one by default. */
const MODES: Partial<Record<ViewerKind, readonly string[]>> = {
  markdown: ['Preview', 'Source'],
  html: ['Page', 'Source'],
}

/** The names a folder's README goes by. Uploads from a command line often carry one with no extension. */
const READMES = [
  'README.md',
  'readme.md',
  'Readme.md',
  'README',
  'readme',
  'README.txt',
]

/** A component in a chunk of its own. */
interface Chunk<Props> {
  /** Fetch the chunk. It resolves when `View` can draw without a wait, or when the fetch failed. */
  load: () => Promise<void>
  /** The component. Before `load` resolves it suspends, as `React.lazy` does. */
  View: ComponentType<Props>
}

/**
 * A component that loads on demand and can be fetched before it is drawn.
 * React keeps a `Suspense` fallback on the screen for 300 ms once it has
 * shown one, so a viewer that suspends shows 300 ms late even when its chunk
 * is cached. A caller that awaits `load` first never shows the fallback.
 *
 * @param loader - Imports the module whose default export is the component.
 * @see https://react.dev/reference/react/lazy
 */
function chunk<Props extends object>(
  loader: () => Promise<{ default: ComponentType<Props> }>
): Chunk<Props> {
  let loaded: ComponentType<Props> | undefined
  let pending: Promise<void> | undefined
  // A failed fetch is left to this one, which throws to the error boundary.
  const Lazy = lazy(loader)
  return {
    load() {
      pending ??= loader().then(
        (module) => {
          loaded = module.default
        },
        () => {
          pending = undefined
        }
      )
      return pending
    },
    View(props: Props) {
      const View = (loaded ?? Lazy) as ComponentType<object>
      return <View {...props} />
    },
  }
}

const CodeView = chunk(() => import('./views/code.tsx'))
const BinaryView = chunk(() => import('./views/binary.tsx'))
const MediaView = chunk(() => import('./views/media.tsx'))
const FrameView = chunk(() => import('./views/frame.tsx'))
const SourceTree = chunk(() => import('./views/tree.tsx'))

/** The viewer of each kind. Each is its own chunk, fetched on first use. */
const VIEWS: Record<ViewerKind, Chunk<ViewProps>> = {
  image: chunk(() => import('./views/image.tsx')),
  video: MediaView,
  audio: MediaView,
  pdf: chunk(() => import('./views/pdf.tsx')),
  markdown: chunk(() => import('./views/markdown.tsx')),
  code: CodeView,
  html: FrameView,
  binary: BinaryView,
}

/** A file to draw: where it is and what it is. */
interface Opened {
  path: readonly string[]
  stat: Stat
}

/** What the pane shows. */
type Shown =
  | (Opened & { readme?: Opened })
  | { path: readonly string[]; error: unknown }

/** Whether the window is wide enough to keep the tree beside the viewer. */
function useWide(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const query = matchMedia('(min-width: 48rem)')
      query.addEventListener('change', listener)
      return () => query.removeEventListener('change', listener)
    },
    () => matchMedia('(min-width: 48rem)').matches
  )
}

/**
 * Catches a viewer that throws while it draws, and shows the error in the
 * pane instead of an empty page.
 *
 * @see https://react.dev/reference/react/Component#catching-rendering-errors-with-an-error-boundary
 */
class ViewBoundary extends Component<
  { children: ReactNode },
  { error?: unknown }
> {
  override state: { error?: unknown } = {}

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error }
  }

  override render(): ReactNode {
    return this.state.error == null ? (
      this.props.children
    ) : (
      <ErrorNotice error={this.state.error} />
    )
  }
}

/**
 * The frame every viewer draws in. Its class names the kind of viewer.
 *
 * @param props.kind - The viewer, such as `code` or `html`.
 * @param props.id - Changes when another file opens, so a viewer never keeps the last file's state.
 */
function ViewFrame(props: { kind: string; id: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        `view view-${props.kind} relative min-h-0 flex-1`,
        props.kind === 'image' || props.kind === 'html' || props.kind === 'pdf'
          ? 'overflow-hidden'
          : 'overflow-auto'
      )}
    >
      <ViewBoundary key={props.id}>
        <Suspense fallback={<Loading />}>{props.children}</Suspense>
      </ViewBoundary>
    </div>
  )
}

/** The bar above a viewer: what is open on the left, what can be done with it on the right. */
function Toolbar(props: {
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

/** A file: a toolbar, then the viewer for its type. */
function FilePane(props: { source: Source; opened: Opened }) {
  const { source, opened } = props
  const { path, stat } = opened
  // A root that is one file has no name. The header already shows its CID, so the pane names what it is.
  const name =
    path.at(-1) ??
    (source.encrypted
      ? shorten(source.title, 12)
      : source.piece?.cid === stat.cid
        ? 'Piece'
        : 'File')
  const kind = viewerKind(stat.type ?? '')
  const modes = MODES[kind]
  const [mode, setMode] = useState(modes?.[0])
  const url = source.url(path)
  const View = (mode === 'Source' ? CodeView : VIEWS[kind]).View
  return (
    <>
      <Toolbar
        meta={[formatBytes(stat.size), stat.type ?? 'unknown type']}
        name={name}
      >
        {modes != null && (
          <ToggleGroup
            aria-label="View"
            onValueChange={(value) => {
              const next = value[0] as string | undefined
              if (next == null) return
              // The other mode's viewer is fetched first, so the switch shows no spinner.
              const viewer = next === 'Source' ? CodeView : VIEWS[kind]
              void viewer.load().then(() => setMode(next))
            }}
            size="sm"
            spacing={0}
            value={mode == null ? [] : [mode]}
            variant="outline"
          >
            {modes.map((label) => (
              <ToggleGroupItem key={label} value={label}>
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        {!source.encrypted && kind === 'html' && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  aria-label="Open as a web page"
                  nativeButton={false}
                  render={<a href={url} />}
                  size="icon-sm"
                  variant="outline"
                />
              }
            >
              <ExternalLink />
            </TooltipTrigger>
            <TooltipContent>Open as a web page</TooltipContent>
          </Tooltip>
        )}
        <Downloads
          name={path.at(-1) ?? source.cid}
          piece={
            // A piece that is one file is the file, so there is one thing to save.
            source.piece != null && source.piece.cid !== stat.cid
              ? source.piece
              : undefined
          }
          size={stat.size}
          url={url}
        />
      </Toolbar>
      <ViewFrame
        id={`${path.join('/')}\n${mode}`}
        kind={mode === 'Source' ? 'code' : kind}
      >
        <View
          name={name}
          path={path}
          saveAs={path.at(-1) ?? source.cid}
          source={source}
          stat={stat}
          url={url}
        />
      </ViewFrame>
    </>
  )
}

/** A directory: its web page, its README, or a hint to pick a file. */
function DirectoryPane(props: {
  source: Source
  opened: Opened & { readme?: Opened }
  onBrowse: (() => void) | undefined
}) {
  const { source, opened } = props
  const { path, stat, readme } = opened
  const name = path.at(-1) ?? (source.encrypted ? source.title : 'Root folder')
  const url = source.url(path, true)
  const id = path.join('/')
  const readmeKind =
    readme == null ? undefined : viewerKind(readme.stat.type ?? '')
  const Readme = readmeKind == null ? undefined : VIEWS[readmeKind].View
  return (
    <>
      <Toolbar
        meta={[stat.index === true ? 'Folder with a web page' : 'Folder']}
        name={name}
      >
        {source.piece != null && <PieceDownload piece={source.piece} />}
        {stat.index === true && !source.encrypted && (
          <Button
            nativeButton={false}
            render={<a href={url} />}
            size="sm"
            variant="outline"
          >
            <ExternalLink data-icon="inline-start" />
            Open web page
          </Button>
        )}
      </Toolbar>
      {stat.index === true ? (
        <ViewFrame id={id} kind="html">
          <FrameView.View
            name={name}
            path={path}
            source={source}
            stat={stat}
            url={url}
          />
        </ViewFrame>
      ) : readme != null && Readme != null ? (
        <ViewFrame id={id} kind={readmeKind ?? 'code'}>
          <Readme
            name={readme.path.at(-1) ?? ''}
            path={readme.path}
            source={source}
            stat={readme.stat}
            url={source.url(readme.path)}
          />
        </ViewFrame>
      ) : (
        <ViewFrame id={id} kind="folder">
          <Empty className="h-full">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderOpen />
              </EmptyMedia>
              <EmptyTitle>Pick a file</EmptyTitle>
              <EmptyDescription>
                This folder has no web page and no README to show.
              </EmptyDescription>
            </EmptyHeader>
            {props.onBrowse != null && (
              <EmptyContent>
                <Button onClick={props.onBrowse} variant="outline">
                  Browse files
                </Button>
              </EmptyContent>
            )}
          </Empty>
        </ViewFrame>
      )}
    </>
  )
}

/** The path as links, the root first. On a narrow window the middle of a long path folds away. */
function Crumbs(props: {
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
 */
function PieceDownload(props: { piece: PieceOrigin }) {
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
function Downloads(props: {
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
          <DropdownMenuItem
            render={
              <a
                href={`${url}${url.includes('?') ? '&' : '?'}download=true&filename=${encodeURIComponent(name)}`}
              />
            }
          >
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

/** One line of the details menu that copies its value: a CID or a name. */
function CopyRow(props: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <DropdownMenuItem
      // The menu stays open, so the row can say that the value was copied.
      closeOnClick={false}
      data-copy={props.label}
      onClick={() => {
        void navigator.clipboard
          .writeText(props.value)
          .then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => undefined)
      }}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-normal text-muted-foreground text-xs">
          {props.label}
        </span>
        <span className="truncate font-mono text-xs">
          {props.value.length > 40 ? shorten(props.value, 14) : props.value}
        </span>
      </span>
      {copied ? (
        <Check aria-label="Copied" className="text-success" />
      ) : (
        <Copy aria-label="Copy" className="text-muted-foreground" />
      )}
    </DropdownMenuItem>
  )
}

/**
 * Why the content can be trusted, as a badge that opens the details: how
 * it was checked, the CIDs with a copy action, where it came from, and a
 * link to the help page.
 *
 * @param props.source - The content.
 * @param props.current - The file or folder that is open, when it is not the root.
 */
function Trust(props: { source: Source; current: Stat | undefined }) {
  const { source, current } = props
  const { encrypted, piece } = source
  const Icon = encrypted ? LockKeyhole : ShieldCheck
  const [providers, setProviders] = useState<string[]>()
  const [rootListed, setRootListed] = useState(false)
  const base = parseSiteHost(location.host)?.base
  // The link follows the open path, which changes while the menu's answer stays.
  const rootUrl =
    rootListed && base != null
      ? contentUrl(
          CID.parse(source.cid),
          base,
          location.protocol,
          location.pathname
        )
      : undefined
  const named = !encrypted && piece == null && source.title !== source.cid
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // The worker reorders its providers as they answer, so each opening asks again.
        if (!open) return
        if (piece != null) setProviders([new URL(piece.provider).host])
        void listProviders(piece != null && !encrypted).then((listed) => {
          if (piece == null)
            setProviders(
              listed.providers.map(
                ({ origin, fallback }) =>
                  `${new URL(origin).host}${fallback === true ? ' (public gateway)' : ''}`
              )
            )
          // A CAR that the routers list also opens under its root, block by block. A share
          // stays where it is unlocked: the root's origin would ask for the link again.
          setRootListed(!encrypted && listed.rootListed === true)
        })
      }}
    >
      <DropdownMenuTrigger
        render={
          <Badge
            className="shrink-0 cursor-pointer"
            data-trust={encrypted ? 'encrypted' : 'verified'}
            render={<button type="button" />}
            variant="outline"
          />
        }
      >
        <Icon className="text-success" data-icon="inline-start" />
        {/* The narrowest phones keep the icon and the name for a screen reader. */}
        <span className="max-[359px]:sr-only">
          {encrypted ? 'Encrypted' : 'Verified'}
        </span>
        <ChevronDown data-icon="inline-end" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 max-w-[90vw]">
        <p className="px-3 py-2 text-muted-foreground text-xs" data-trust-how>
          {encrypted
            ? 'Decrypted in this browser. The key never leaves this page.'
            : piece == null
              ? 'Every block was checked against its CID in this browser.'
              : // A piece that is one file has its size in the toolbar. A CAR's size is shown nowhere else.
                `The whole piece${piece.cid === source.cid ? '' : `, a CAR of ${formatBytes(piece.size)},`} was checked against its PieceCID in this browser.`}
        </p>
        <DropdownMenuSeparator />
        {named && <CopyRow label="DNSLink name" value={source.title} />}
        {piece != null && <CopyRow label="PieceCID" value={piece.cid} />}
        {piece?.cid !== source.cid && (
          <CopyRow
            label={encrypted ? 'Encrypted root CID' : 'Root CID'}
            value={source.cid}
          />
        )}
        {!encrypted && current != null && current.cid !== source.cid && (
          <CopyRow
            label={current.kind === 'directory' ? 'This folder' : 'This file'}
            value={current.cid}
          />
        )}
        {rootUrl != null && (
          <DropdownMenuItem data-trust-root render={<a href={rootUrl} />}>
            <ExternalLink />
            Open under the root CID
          </DropdownMenuItem>
        )}
        {providers != null && providers.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <div className="px-3 py-2 text-xs" data-trust-providers>
              <span className="text-muted-foreground">
                {providers.length === 1
                  ? 'Storage provider'
                  : 'Storage providers'}
              </span>
              <ul className="mt-1 flex flex-col gap-0.5 font-mono">
                {providers.slice(0, 6).map((host) => (
                  <li className="truncate" key={host}>
                    {host}
                  </li>
                ))}
                {providers.length > 6 && (
                  <li className="font-sans text-muted-foreground">
                    and {providers.length - 6} more
                  </li>
                )}
              </ul>
            </div>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-trust-help
          render={
            <a
              href={helpUrl(
                encrypted ? 'shares' : piece == null ? 'verification' : 'pieces'
              )}
            />
          }
        >
          <CircleQuestionMark />
          {encrypted ? 'How shares work' : 'How this is checked'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The file browser.
 *
 * @param props.source - The content.
 * @param props.initialPath - The path to open first.
 */
function Explorer(props: { source: Source; initialPath: readonly string[] }) {
  const { source, initialPath } = props
  const hasTree = source.root.kind === 'directory'
  const wide = useWide()
  const [path, setPath] = useState(initialPath)
  const [shown, setShown] = useState<Shown>()
  const [sheet, setSheet] = useState(false)
  const latest = useRef(0)
  /** The path that is open, for the listeners that outlive a render. */
  const current = useRef(initialPath)

  /** Open a path: update the address bar, the crumbs, the tree, and the pane. */
  const go = useCallback(
    async (
      target: readonly string[],
      push: boolean,
      keepSheet = false
    ): Promise<void> => {
      const turn = ++latest.current
      const stale = (): boolean => turn !== latest.current
      // A folder picked in the sheet opens there, so the sheet stays for the next pick.
      if (!keepSheet) setSheet(false)
      current.current = target
      setPath(target)
      try {
        const stat =
          target.length === 0 ? source.root : await source.stat(target)
        if (stale()) return
        const address = source.pageUrl(target, stat)
        // A share's entry also records that its key was removed, so the state is added to.
        const state = { ...(history.state as object | null), path: target }
        if (push) history.pushState(state, '', address ?? location.href)
        else {
          // An entry that is replaced keeps its `#section` when it names the same page.
          const next = new URL(address ?? location.href, location.href)
          if (next.pathname === location.pathname) next.hash = location.hash
          history.replaceState(state, '', next)
        }
        document.title = `${target.at(-1) ?? shorten(source.title, 12)} · filecoin.page`
        let readme: Opened | undefined
        if (stat.kind === 'directory' && stat.index !== true)
          for (const name of READMES) {
            const readmePath = [...target, name]
            const found = await source.stat(readmePath).catch(() => undefined)
            if (stale()) return
            if (found?.kind !== 'file') continue
            const kind = viewerKind(found.type ?? '')
            if (kind !== 'markdown' && kind !== 'code') continue
            readme = { path: readmePath, stat: found }
            break
          }
        // The viewer's chunk is fetched before the pane changes, so the pane never shows a fallback.
        const viewer =
          stat.kind === 'directory'
            ? stat.index === true
              ? FrameView
              : readme == null
                ? undefined
                : VIEWS[viewerKind(readme.stat.type ?? '')]
            : VIEWS[viewerKind(stat.type ?? '')]
        await viewer?.load()
        if (stale()) return
        setShown(
          readme == null
            ? { path: target, stat }
            : { path: target, stat, readme }
        )
      } catch (error) {
        if (stale()) return
        // biome-ignore lint/suspicious/noConsole: an unexpected error is worth a stack trace in the console
        if (!(error instanceof AppError)) console.error(error)
        setShown({ path: target, error })
      }
    },
    [source]
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: the first path opens once
  useEffect(() => {
    void go(initialPath, false)
    const onPop = (event: PopStateEvent): void => {
      const state = event.state as { path?: string[] } | null
      // A click on a `#section` link in a Markdown file adds an entry with no state, and the
      // browser scrolls to the section. The file that is open stays open.
      if (state?.path != null) void go(state.path, false)
    }
    // The entry of a fragment gets the open path, so Back and Forward return to the right file.
    const onHash = (): void => {
      const state = history.state as { path?: string[] } | null
      if (state?.path == null)
        history.replaceState({ ...state, path: current.current }, '')
    }
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onHash)
    }
  }, [go])

  const open = useCallback(
    (target: readonly string[], directory = false) =>
      void go(target, true, directory),
    [go]
  )
  const [treeLoaded, setTreeLoaded] = useState(false)
  useEffect(() => {
    if (hasTree) void SourceTree.load().then(() => setTreeLoaded(true))
  }, [hasTree])
  const tree = hasTree && treeLoaded && (
    <Suspense fallback={null}>
      <SourceTree.View
        directory={
          shown != null &&
          'stat' in shown &&
          shown.path === path &&
          shown.stat.kind === 'directory'
        }
        onOpen={open}
        path={path}
        source={source}
      />
    </Suspense>
  )

  return (
    <div className="grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[3rem_minmax(0,1fr)]">
      <header className="flex min-w-0 items-center gap-3 border-b px-3">
        {hasTree && !wide && (
          <Sheet onOpenChange={setSheet} open={sheet}>
            <SheetTrigger
              render={
                <Button aria-label="Files" size="icon-sm" variant="ghost" />
              }
            >
              <PanelLeft />
            </SheetTrigger>
            <SheetContent className="gap-0" side="left">
              <SheetHeader className="border-b">
                <SheetTitle>Files</SheetTitle>
                <SheetDescription className="sr-only">
                  Pick a file or a folder to open it.
                </SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1">{tree}</div>
            </SheetContent>
          </Sheet>
        )}
        <a
          aria-label="filecoin.page"
          className="shrink-0 rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          href={homeUrl()}
        >
          <Logo className="size-6" />
        </a>
        <Crumbs onOpen={open} path={path} source={source} wide={wide} />
        <span className="flex-1" />
        <Trust
          current={
            shown != null && 'stat' in shown && shown.path.length > 0
              ? shown.stat
              : undefined
          }
          source={source}
        />
      </header>
      <div className="flex min-h-0">
        {hasTree && wide && (
          <aside className="w-72 shrink-0 border-r bg-muted/30">{tree}</aside>
        )}
        <main className="flex min-w-0 flex-1 flex-col">
          {shown == null ? (
            <Loading />
          ) : 'error' in shown ? (
            <ErrorNotice error={shown.error} />
          ) : shown.stat.kind === 'directory' ? (
            <DirectoryPane
              onBrowse={hasTree && !wide ? () => setSheet(true) : undefined}
              opened={shown}
              source={source}
            />
          ) : (
            <FilePane
              key={shown.path.join('/')}
              opened={shown}
              source={source}
            />
          )}
        </main>
      </div>
    </div>
  )
}

/**
 * Open the file browser.
 *
 * @param source - The content.
 * @param initialPath - The path to open first.
 */
export function openExplorer(
  source: Source,
  initialPath: readonly string[]
): void {
  mount(<Explorer initialPath={initialPath} source={source} />)
}
