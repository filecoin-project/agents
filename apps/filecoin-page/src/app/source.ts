/**
 * What the file browser shows. Stored content and a decrypted share are the
 * same to every viewer: a tree of paths, and a URL that serves each file's
 * bytes with range support.
 *
 * @module
 */

import { encodePath } from '../shared/address.ts'
import { viewerKind } from '../shared/media.ts'
import { BROWSE_PREFIX, type Stat, type TreeEntry } from '../shared/protocol.ts'
import { listTree, statPath } from './sw-client.ts'

/** Content the file browser can show. */
export interface Source {
  /** Whether the bytes are decrypted in this page. */
  readonly encrypted: boolean
  /** The name shown for the root: a CID, a DNSLink name, or a share's file or folder name. */
  readonly title: string
  /** The root CID, for the header. For a share, the encrypted root CID. */
  readonly cid: string
  /** What the root is. */
  readonly root: Stat
  /** What a path names. */
  stat(path: readonly string[]): Promise<Stat>
  /** Every entry under the root, in batches. Resolves with whether the listing was cut. */
  tree(
    onEntries: (entries: TreeEntry[]) => void,
    signal?: AbortSignal
  ): Promise<{ truncated: boolean }>
  /** The URL that serves a path's bytes. A directory's URL ends with a slash. */
  url(path: readonly string[], directory?: boolean): string
  /**
   * The address-bar URL for a path, or `undefined` when paths must stay out
   * of URLs, as a share's file names must.
   */
  pageUrl(path: readonly string[], stat: Stat): string | undefined
  /** Whether Markdown may load images from other sites. A share never does: the request would tell that site who opened it. */
  readonly remoteImages: boolean
  /** The piece the content was read from, on a piece's origin. */
  readonly piece?: PieceOrigin | undefined
}

/** The piece behind a {@link Source}. */
export interface PieceOrigin {
  /** The PieceCID v2. */
  cid: string
  /** The piece's size in bytes. */
  size: number
  /** The origin of the storage provider it came from. */
  provider: string
}

/** Whether the service worker answers a top-level navigation to this path with the bytes instead of the file browser. */
export const rendersAsPage = (stat: Stat): boolean =>
  stat.kind === 'directory'
    ? stat.index === true
    : viewerKind(stat.type ?? '') === 'html'

/**
 * The content of this origin's root CID, served by the service worker.
 *
 * @param title - The name shown for the root: the root CID, the DNSLink name, or the PieceCID.
 * @param root - The root's stat.
 * @param piece - The piece the content was read from, on a piece's origin.
 */
export function storedSource(
  title: string,
  root: Stat,
  piece?: PieceOrigin
): Source {
  return {
    piece,
    encrypted: false,
    title,
    cid: root.cid,
    root,
    stat: statPath,
    tree: (onEntries, signal) => listTree([], onEntries, signal),
    url: (path, directory = false) =>
      encodePath(path) + (directory && path.length > 0 ? '/' : ''),
    // A path that is a web page keeps the file browser only under the browse prefix.
    pageUrl: (path, stat) =>
      (rendersAsPage(stat) ? BROWSE_PREFIX : '') +
      (path.length === 0 ? '/' : encodePath(path)),
    remoteImages: true,
  }
}
