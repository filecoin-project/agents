/**
 * The file browser: a tree of the root on the left and a viewer on the
 * right. Stored content and decrypted shares both open here, through a
 * {@link Source}.
 *
 * @module
 */

import { parseSiteHost } from '../shared/address.ts'
import { type ViewerKind, viewerKind } from '../shared/media.ts'
import type { Stat } from '../shared/protocol.ts'
import { formatBytes, h, ICONS, icon, shorten } from './dom.ts'
import { showError } from './error.ts'
import type { Source } from './source.ts'
import { AppError } from './sw-client.ts'

/** What a viewer gets. */
export interface ViewContext {
  /** The element to fill. */
  pane: HTMLElement
  source: Source
  path: readonly string[]
  stat: Stat
  /** The file's name. */
  name: string
  /** The URL that serves the file's bytes. */
  url: string
  /** Aborts when another file opens. */
  signal: AbortSignal
}

/** A viewer fills the pane, and may return a function that releases what it holds. */
export type View = (
  context: ViewContext
) => undefined | (() => void) | Promise<undefined | (() => void)>

/** The modes a file opens in, first one by default. */
const MODES: Partial<Record<ViewerKind, readonly string[]>> = {
  markdown: ['Preview', 'Source'],
  html: ['Page', 'Source'],
}

/** Load the viewer for a kind and mode. Each is its own chunk, fetched on first use. */
async function loadView(
  kind: ViewerKind,
  mode: string | undefined
): Promise<View> {
  if (mode === 'Source') return (await import('./views/code.ts')).codeView
  switch (kind) {
    case 'image':
      return (await import('./views/image.ts')).imageView
    case 'video':
    case 'audio':
      return (await import('./views/media.ts')).mediaView
    case 'pdf':
      return (await import('./views/pdf.ts')).pdfView
    case 'markdown':
      return (await import('./views/markdown.ts')).markdownView
    case 'code':
      return (await import('./views/code.ts')).codeView
    case 'html':
      return (await import('./views/frame.ts')).frameView
    default:
      return (await import('./views/binary.ts')).binaryView
  }
}

/**
 * Open the file browser.
 *
 * @param app - The element to fill.
 * @param source - The content.
 * @param initialPath - The path to open first.
 */
export async function openExplorer(
  app: HTMLElement,
  source: Source,
  initialPath: readonly string[]
): Promise<void> {
  const hasTree = source.root.kind === 'directory'
  const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Path' })
  const pane = h('main', { class: 'pane' })
  const side = h('aside', { class: 'side' })
  const base = parseSiteHost(location.host)?.base ?? location.host
  const menu = h(
    'button',
    {
      class: 'icon-button menu',
      type: 'button',
      'aria-label': 'Files',
      onclick: () => shell.classList.toggle('side-open'),
    },
    icon(ICONS.menu, 18)
  )
  const shell = h(
    'div',
    { class: hasTree ? 'shell with-side' : 'shell' },
    h(
      'header',
      { class: 'bar' },
      hasTree && menu,
      h(
        'a',
        { class: 'brand', href: `${location.protocol}//${base}/` },
        'filecoin.page'
      ),
      crumbs,
      h(
        'span',
        {
          class: source.encrypted ? 'badge encrypted' : 'badge',
          title: source.encrypted
            ? 'Decrypted in this browser. The key never leaves this page.'
            : 'Every block was checked against its CID in this browser.',
        },
        icon(source.encrypted ? ICONS.lock : ICONS.shield, 14),
        source.encrypted ? 'Encrypted' : 'Verified'
      )
    ),
    h('div', { class: 'body' }, hasTree && side, pane)
  )
  app.replaceChildren(shell)

  let current:
    | { abort: AbortController; cleanup?: (() => void) | undefined }
    | undefined
  let selectInTree:
    | ((path: readonly string[], directory: boolean) => void)
    | undefined

  /** Draw the path as links, the root first. */
  const drawCrumbs = (path: readonly string[]): void => {
    const rootLabel = shorten(source.title, 12)
    const parts: Node[] = [
      h(
        'a',
        {
          href: '#',
          title: source.encrypted
            ? source.title
            : `${source.title} (${source.cid})`,
          onclick: (event: Event) => {
            event.preventDefault()
            void go([], true)
          },
        },
        rootLabel
      ),
    ]
    path.forEach((segment, index) => {
      parts.push(h('span', { class: 'sep' }, '/'))
      const target = path.slice(0, index + 1)
      parts.push(
        index === path.length - 1
          ? h('span', { 'aria-current': 'page' }, segment)
          : h(
              'a',
              {
                href: '#',
                onclick: (event: Event) => {
                  event.preventDefault()
                  void go(target, true)
                },
              },
              segment
            )
      )
    })
    crumbs.replaceChildren(...parts)
  }

  /** Fill the pane for a file: a toolbar, then the viewer for its type. */
  const drawFile = async (
    path: readonly string[],
    stat: Stat,
    signal: AbortSignal,
    mode?: string
  ): Promise<undefined | (() => void)> => {
    const name = path.at(-1) ?? shorten(source.title, 12)
    const kind = viewerKind(stat.type ?? '')
    const modes = MODES[kind]
    const active = mode ?? modes?.[0]
    const url = source.url(path)
    const content = h('div', {
      class: `view view-${active === 'Source' ? 'code' : kind}`,
    })
    const download = path.at(-1) ?? `${source.cid}`
    pane.replaceChildren(
      h(
        'div',
        { class: 'toolbar' },
        h('strong', { class: 'name', title: name }, name),
        h(
          'span',
          { class: 'meta' },
          `${stat.type ?? 'unknown type'} · ${formatBytes(stat.size)}`
        ),
        h('span', { class: 'grow' }),
        modes != null &&
          h(
            'span',
            { class: 'segmented', role: 'group' },
            ...modes.map((label) =>
              h(
                'button',
                {
                  type: 'button',
                  'aria-pressed': String(label === active),
                  onclick: () => {
                    if (label === active || current == null) return
                    current.cleanup?.()
                    void drawFile(path, stat, signal, label).then((cleanup) => {
                      if (current != null) current.cleanup = cleanup
                    })
                  },
                },
                label
              )
            )
          ),
        !source.encrypted &&
          kind === 'html' &&
          h(
            'a',
            {
              class: 'icon-button',
              href: url,
              title: 'Open as a web page',
              'aria-label': 'Open as a web page',
            },
            icon(ICONS.external)
          ),
        h(
          'a',
          { class: 'button', href: url, download },
          icon(ICONS.download),
          'Download'
        )
      ),
      content
    )
    const view = await loadView(kind, active)
    if (signal.aborted) return undefined
    return await view({ pane: content, source, path, stat, name, url, signal })
  }

  /** Fill the pane for a directory: its web page, its README, or a hint. */
  const drawDirectory = async (
    path: readonly string[],
    stat: Stat,
    signal: AbortSignal
  ): Promise<undefined | (() => void)> => {
    const content = h('div', { class: 'view' })
    const name =
      path.at(-1) ?? (source.encrypted ? source.title : 'Root folder')
    const url = source.url(path, true)
    pane.replaceChildren(
      h(
        'div',
        { class: 'toolbar' },
        h('strong', { class: 'name' }, name),
        h(
          'span',
          { class: 'meta' },
          stat.index === true ? 'folder with a web page' : 'folder'
        ),
        h('span', { class: 'grow' }),
        stat.index === true &&
          !source.encrypted &&
          h(
            'a',
            { class: 'button', href: url },
            icon(ICONS.external),
            'Open web page'
          )
      ),
      content
    )
    if (stat.index === true) {
      content.className = 'view view-html'
      const { frameView } = await import('./views/frame.ts')
      return await frameView({
        pane: content,
        source,
        path,
        stat,
        name,
        url,
        signal,
      })
    }
    // Uploads from a command line often carry a README with no extension.
    for (const readme of [
      'README.md',
      'readme.md',
      'Readme.md',
      'README',
      'readme',
      'README.txt',
    ]) {
      const readmePath = [...path, readme]
      const found = await source.stat(readmePath).catch(() => undefined)
      if (signal.aborted) return undefined
      if (found?.kind !== 'file') continue
      const kind = viewerKind(found.type ?? '')
      if (kind !== 'markdown' && kind !== 'code') continue
      content.className = `view view-${kind}`
      const view = await loadView(kind, MODES[kind]?.[0])
      if (signal.aborted) return undefined
      return await view({
        pane: content,
        source,
        path: readmePath,
        stat: found,
        name: readme,
        url: source.url(readmePath),
        signal,
      })
    }
    content.append(
      h(
        'div',
        { class: 'notice quiet' },
        icon(ICONS.files, 28),
        h('p', {}, 'Pick a file from the tree.')
      )
    )
    return undefined
  }

  /** Open a path: update the address bar, the crumbs, the tree, and the pane. */
  async function go(path: readonly string[], push: boolean): Promise<void> {
    current?.abort.abort()
    current?.cleanup?.()
    const abort = new AbortController()
    current = { abort }
    shell.classList.remove('side-open')
    drawCrumbs(path)
    try {
      const stat = path.length === 0 ? source.root : await source.stat(path)
      if (abort.signal.aborted) return
      const address = source.pageUrl(path, stat)
      // A share's entry also records that its key was removed, so the state is added to.
      const state = { ...(history.state as object | null), path }
      if (push) history.pushState(state, '', address ?? location.href)
      else history.replaceState(state, '', address ?? location.href)
      document.title = `${path.at(-1) ?? shorten(source.title, 12)} · filecoin.page`
      selectInTree?.(path, stat.kind === 'directory')
      const cleanup =
        stat.kind === 'directory'
          ? await drawDirectory(path, stat, abort.signal)
          : await drawFile(path, stat, abort.signal)
      if (current?.abort === abort) current.cleanup = cleanup
      else cleanup?.()
    } catch (error) {
      if (abort.signal.aborted) return
      // biome-ignore lint/suspicious/noConsole: an unexpected error is worth a stack trace in the console
      if (!(error instanceof AppError)) console.error(error)
      showError(pane, error)
    }
  }

  window.addEventListener('popstate', (event) => {
    const state = event.state as { path?: string[] } | null
    void go(state?.path ?? [], false)
  })

  if (hasTree) {
    void import('./views/tree.ts').then(({ mountTree }) => {
      selectInTree = mountTree(
        side,
        source,
        initialPath,
        (path) => void go(path, true)
      )
    })
  }
  await go(initialPath, false)
}
