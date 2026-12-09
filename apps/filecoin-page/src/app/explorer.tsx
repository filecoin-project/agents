/**
 * The file browser: a tree of the root on the left and a viewer on the
 * right. Stored content and decrypted shares both open here, through a
 * {@link Source}.
 *
 * @module
 */

import { ExternalLink, FolderOpen, PanelLeft } from 'lucide-react'
import {
  Component,
  type ComponentType,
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
import { Button } from '@/components/ui/button'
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
import { type ViewerKind, viewerKind } from '../shared/media.ts'
import type { Stat } from '../shared/protocol.ts'
import { ErrorNotice } from './error.tsx'
import { Crumbs, Downloads, PieceDownload, Toolbar } from './explorer-bar.tsx'
import type { Source } from './source.ts'
import { AppError } from './sw-client.ts'
import { Trust } from './trust.tsx'
import { homeUrl, mount } from './ui.tsx'
import BinaryView from './views/binary.tsx'
import FrameView from './views/frame.tsx'
import MediaView from './views/media.tsx'
import { Loading, type ViewProps } from './views/shared.tsx'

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

/** A viewer that is either bundled directly or loaded on demand via {@link chunk}. */
type Viewer<Props> = ComponentType<Props> | Chunk<Props>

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

/** The React component for a bundled or lazy {@link Viewer}. */
const viewOf = <Props,>(viewer: Viewer<Props>): ComponentType<Props> =>
  typeof viewer === 'function' ? viewer : viewer.View

/** Preload a lazy {@link Viewer}, or return `undefined` if it is already bundled. */
const loadViewer = <Props,>(
  viewer: Viewer<Props> | undefined
): Promise<void> | undefined =>
  viewer != null && typeof viewer !== 'function' ? viewer.load() : undefined

const CodeView = chunk(() => import('./views/code.tsx'))
const SourceTree = chunk(() => import('./views/tree.tsx'))

/** The viewer of each kind. Heavy viewers load lazily; tiny zero-dep viewers stay bundled. */
const VIEWS: Record<ViewerKind, Viewer<ViewProps>> = {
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
  const View = viewOf(mode === 'Source' ? CodeView : VIEWS[kind])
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
              const pending = loadViewer(
                next === 'Source' ? CodeView : VIEWS[kind]
              )
              if (pending == null) setMode(next)
              else void pending.then(() => setMode(next))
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
  const Readme = readmeKind == null ? undefined : viewOf(VIEWS[readmeKind])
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
          <FrameView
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
            ? stat.index === true || readme == null
              ? undefined
              : VIEWS[viewerKind(readme.stat.type ?? '')]
            : VIEWS[viewerKind(stat.type ?? '')]
        await loadViewer(viewer)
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
