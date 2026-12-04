import { FileTree as TreeModel } from '@pierre/trees'
import { FileTree } from '@pierre/trees/react'
import { useEffect, useSyncExternalStore } from 'react'
import type { Source } from '../source.ts'

/** The listing of one source: the tree's model, and how far the listing got. */
interface Listing {
  model: TreeModel
  /** The line under the tree. */
  status: string
  /** Whether each listed path is a directory. */
  kinds: Map<string, boolean>
  /** The path that is open, joined with slashes. */
  selected: string
  /** A path to select once the listing reaches it. */
  wanted: string | undefined
  /** Called when the user picks a file or a folder. */
  onOpen: (path: string[], directory: boolean) => void
  listeners: Set<() => void>
}

/**
 * One listing per source, kept outside React. The sidebar unmounts when a
 * small screen closes its sheet, and the tree must not list the folder again
 * each time it opens.
 */
const listings = new WeakMap<Source, Listing>()

/** Select a path in the tree, opening the folders above it. Returns false while the path is not listed yet. */
function select(listing: Listing, key: string): boolean {
  if (key === '') return true
  const { model, kinds } = listing
  const parts = key.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    const parent = model.getItem(`${parts.slice(0, depth).join('/')}/`)
    if (parent != null && 'expand' in parent) parent.expand()
  }
  const item = model.getItem(kinds.get(key) === true ? `${key}/` : key)
  if (item == null) return false
  if (!item.isSelected()) item.select()
  model.scrollToPath(item.getPath(), { offset: 'nearest' })
  return true
}

/** Start listing a source, or return the listing that already runs. */
function listingOf(source: Source): Listing {
  const existing = listings.get(source)
  if (existing != null) return existing
  const listing: Listing = {
    model: new TreeModel({
      paths: [],
      search: true,
      flattenEmptyDirectories: true,
      onSelectionChange(paths) {
        const picked = paths.at(-1)
        if (picked == null) return
        const key = picked.endsWith('/') ? picked.slice(0, -1) : picked
        if (key === listing.selected) return
        listing.selected = key
        listing.onOpen(key.split('/'), picked.endsWith('/'))
      },
    }),
    status: 'Listing files…',
    kinds: new Map(),
    selected: '',
    wanted: undefined,
    onOpen: () => undefined,
    listeners: new Set(),
  }
  listings.set(source, listing)
  const say = (status: string): void => {
    listing.status = status
    for (const listener of listing.listeners) listener()
  }
  const items = (count: number): string =>
    `${count} ${count === 1 ? 'item' : 'items'}`
  let count = 0
  source
    .tree((entries) => {
      count += entries.length
      for (const entry of entries)
        listing.kinds.set(entry.path, entry.kind === 'directory')
      listing.model.batch(
        entries.map((entry) => ({
          type: 'add' as const,
          path: entry.kind === 'directory' ? `${entry.path}/` : entry.path,
        }))
      )
      say(`${items(count)}…`)
      if (listing.wanted != null && select(listing, listing.wanted))
        listing.wanted = undefined
    }, new AbortController().signal)
    .then(({ truncated }) => {
      say(
        truncated ? `First ${count} items. This folder has more.` : items(count)
      )
    })
    .catch((error: unknown) => {
      say(error instanceof Error ? error.message : 'The listing failed')
    })
  return listing
}

/**
 * The file tree of a source. The tree is `@pierre/trees`: it draws only the
 * rows in view, so a folder with thousands of files stays fast. Entries
 * arrive one directory at a time and are added as they come.
 *
 * @param props.source - The content to list.
 * @param props.path - The path that is open.
 * @param props.directory - Whether the open path is a directory.
 * @param props.onOpen - Called when the user picks a file or a folder, with whether it is a folder.
 * @see https://trees.software/docs
 */
export default function SourceTree(props: {
  source: Source
  path: readonly string[]
  directory: boolean
  onOpen: (path: string[], directory: boolean) => void
}) {
  const listing = listingOf(props.source)
  listing.onOpen = props.onOpen
  const status = useSyncExternalStore(
    (listener) => {
      listing.listeners.add(listener)
      return () => listing.listeners.delete(listener)
    },
    () => listing.status
  )
  const key = props.path.join('/')
  const { directory } = props
  useEffect(() => {
    const previous = listing.selected
    // Back at the root nothing is selected, so a click on the row that was open opens it again.
    if (key === '' && previous !== '') {
      const old = listing.model.getItem(
        listing.kinds.get(previous) === true ? `${previous}/` : previous
      )
      if (old?.isSelected() === true) old.deselect()
    }
    listing.selected = key
    listing.kinds.set(key, listing.kinds.get(key) ?? directory)
    listing.wanted = select(listing, key) ? undefined : key
  }, [listing, key, directory])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <FileTree
        className="fp-tree min-h-0 flex-1 px-1 pt-2"
        model={listing.model}
      />
      <p
        className="shrink-0 border-t px-4 py-2 text-xs text-muted-foreground tabular-nums"
        data-slot="tree-status"
      >
        {status}
      </p>
    </div>
  )
}
