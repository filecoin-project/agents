import { FileTree } from '@pierre/trees'
import { h } from '../dom.ts'
import type { Source } from '../source.ts'

/**
 * Mount the file tree of a source in the sidebar. The tree is
 * `@pierre/trees`: it draws only the rows in view, so a folder with
 * thousands of files stays fast. Entries arrive one directory at a time and
 * are added as they come.
 *
 * @see https://trees.software/docs
 *
 * @param side - The sidebar element.
 * @param source - The content to list.
 * @param initial - The path that is open.
 * @param onOpen - Called when the user picks a file or a folder.
 * @returns A function that moves the selection to a path.
 */
export function mountTree(
  side: HTMLElement,
  source: Source,
  initial: readonly string[],
  onOpen: (path: string[]) => void
): (path: readonly string[], directory: boolean) => void {
  const status = h('p', { class: 'side-status' }, 'Listing files…')
  const host = h('div', { class: 'tree' })
  side.replaceChildren(host, status)
  let selected = initial.join('/')
  let wanted: { key: string; directory: boolean } | undefined = {
    key: selected,
    directory: false,
  }
  const kinds = new Map<string, boolean>()

  const tree = new FileTree({
    paths: [],
    search: true,
    flattenEmptyDirectories: true,
    onSelectionChange(paths) {
      const picked = paths.at(-1)
      if (picked == null) return
      const key = picked.endsWith('/') ? picked.slice(0, -1) : picked
      if (key === selected) return
      selected = key
      onOpen(key.split('/'))
    },
  })
  tree.render({ containerWrapper: host })

  /** Select a path in the tree, opening the folders above it. Returns false while the path is not listed yet. */
  const select = (key: string): boolean => {
    if (key === '') return true
    const parts = key.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const parent = tree.getItem(`${parts.slice(0, depth).join('/')}/`)
      if (parent != null && 'expand' in parent) parent.expand()
    }
    const item = tree.getItem(kinds.get(key) === true ? `${key}/` : key)
    if (item == null) return false
    if (!item.isSelected()) item.select()
    tree.scrollToPath(item.getPath(), { offset: 'nearest' })
    return true
  }

  const abort = new AbortController()
  let count = 0
  source
    .tree((entries) => {
      count += entries.length
      for (const entry of entries)
        kinds.set(entry.path, entry.kind === 'directory')
      tree.batch(
        entries.map((entry) => ({
          type: 'add' as const,
          path: entry.kind === 'directory' ? `${entry.path}/` : entry.path,
        }))
      )
      status.textContent = `${count} ${count === 1 ? 'item' : 'items'}…`
      if (wanted != null && select(wanted.key)) wanted = undefined
    }, abort.signal)
    .then(({ truncated }) => {
      status.textContent = truncated
        ? `First ${count} items. This folder has more.`
        : `${count} ${count === 1 ? 'item' : 'items'}`
    })
    .catch((error: unknown) => {
      if (abort.signal.aborted) return
      status.textContent =
        error instanceof Error ? error.message : 'The listing failed'
    })

  return (path, directory) => {
    const key = path.join('/')
    selected = key
    kinds.set(key, kinds.get(key) ?? directory)
    wanted = select(key) ? undefined : { key, directory }
  }
}
