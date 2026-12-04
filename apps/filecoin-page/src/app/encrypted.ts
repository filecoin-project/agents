/**
 * Encrypted uploads. The envelope is fetched and verified like any other
 * file, then decrypted in this page with `@filecoin-project/encryption`.
 * The key stays in this page's memory: the service worker asks the page for
 * each decrypted byte range and never sees the key.
 *
 * @see https://github.com/filecoin-project/agents/tree/main/packages/encryption
 * @module
 */

import {
  type Archive,
  ENCRYPTED_FILE_NAME,
  errorCode,
  openArchive,
  type ParsedShare,
  parseShareLink,
  shareKey,
  shareKeyResolver,
} from '@filecoin-project/encryption'
import type { CID } from 'multiformats/cid'
import { contentUrl, parseSiteHost } from '../shared/address.ts'
import { typeFromBytes, typeFromName } from '../shared/media.ts'
import {
  ENCRYPTED_PREFIX,
  type ReadChunk,
  type ReadHead,
  type ReadRequest,
  type Stat,
  type TreeEntry,
} from '../shared/protocol.ts'
import { parseRange, resolveRange } from '../shared/range.ts'
import { h, ICONS, icon } from './dom.ts'
import { sessions } from './main.ts'
import type { Source } from './source.ts'
import { AppError, statPath } from './sw-client.ts'

/** Bytes of the envelope read up front: its header and, for a small upload, all of its metadata. */
const HEAD_BYTES = 256 * 1024

/** A read from the envelope with range requests, answered by the service worker with verified bytes. */
type EnvelopeSource = Exclude<Parameters<typeof openArchive>[0], Uint8Array>

/** What the reference viewer says when a reload finds the key gone. */
const KEY_REMOVED =
  'The key was removed from the address bar when this share opened, so a reload cannot read it. Open the share link again, or paste its Access key.'

/**
 * The envelope of this origin's root CID as a random-access source. The
 * first {@link HEAD_BYTES} are fetched once and kept, so opening an archive
 * costs one request.
 *
 * @param url - The envelope's URL on this origin.
 * @param size - The envelope's size in bytes.
 */
async function envelopeSource(
  url: string,
  size: number
): Promise<EnvelopeSource> {
  const read = async (
    offset: number,
    length: number,
    signal?: AbortSignal
  ): Promise<Response> => {
    const response = await fetch(url, {
      headers: { range: `bytes=${offset}-${offset + length - 1}` },
      ...(signal == null ? {} : { signal }),
    })
    if (
      response.status !== 206 &&
      !(response.status === 200 && offset === 0 && length === size)
    )
      throw new AppError(
        'unavailable',
        (await response.text()) || 'The encrypted file could not be read'
      )
    return response
  }
  const headLength = Math.min(size, HEAD_BYTES)
  const head = new Uint8Array(await (await read(0, headLength)).arrayBuffer())
  return {
    size,
    async openRange(offset, length, signal) {
      if (offset + length <= head.length) {
        const bytes = head.subarray(offset, offset + length)
        return new Response(bytes).body as ReadableStream<Uint8Array>
      }
      const response = await read(offset, length, signal)
      if (response.body == null)
        throw new AppError('unavailable', 'The response has no body')
      return response.body
    },
  }
}

/** Serve one read of a decrypted file to the service worker. */
function serve(
  archive: Archive,
  files: Map<string, TreeEntry>,
  request: ReadRequest
): void {
  const { port } = request
  const fail = (status: number, message: string): void => {
    port.postMessage({ ok: false, status, message } satisfies ReadHead)
    port.close()
  }
  let path = request.path.join('/')
  if (files.get(path)?.kind === 'directory') path = `${path}/index.html`
  const entry = files.get(path)
  if (entry == null || entry.kind !== 'file') {
    fail(404, 'Not found')
    return
  }
  const parsed = parseRange(request.range)
  const range =
    parsed == null
      ? { start: 0, end: entry.size }
      : resolveRange(parsed, entry.size)
  if (range == null) {
    fail(416, 'The range starts past the end of the file')
    return
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const open = (): ReadableStreamDefaultReader<Uint8Array> => {
    reader ??= archive
      .open(path, { offset: range.start, length: range.end - range.start })
      .getReader()
    return reader
  }
  port.onmessage = (event: MessageEvent<'pull' | 'cancel'>) => {
    if (event.data === 'cancel') {
      void reader?.cancel().catch(() => undefined)
      port.close()
      return
    }
    open()
      .read()
      .then(({ done, value }) => {
        if (done) {
          port.postMessage({ done: true } satisfies ReadChunk)
          port.close()
          return
        }
        // A copy with its own buffer moves to the worker without a second copy.
        const bytes =
          value.byteLength === value.buffer.byteLength ? value : value.slice()
        port.postMessage({ bytes } satisfies ReadChunk, [bytes.buffer])
      })
      .catch(() => {
        port.postMessage({ error: 'Decryption failed' } satisfies ReadChunk)
        port.close()
      })
  }
  port.postMessage({
    ok: true,
    type: typeFromName(path) ?? 'application/octet-stream',
    size: entry.size,
    start: range.start,
    end: range.end,
  } satisfies ReadHead)
}

/** The first bytes of a file, for a type the name does not give. */
async function sniff(
  archive: Archive,
  path: string,
  size: number
): Promise<string> {
  const reader = archive
    .open(path, { offset: 0, length: Math.min(size, 512) })
    .getReader()
  const { value } = await reader.read()
  await reader.cancel().catch(() => undefined)
  return typeFromBytes(value ?? new Uint8Array())
}

/**
 * A decrypted archive as a {@link Source}. Its files are served under
 * `/_fp/enc/{session}/`, a path that works only while this page is open.
 *
 * @param archive - The open archive.
 * @param cid - The encrypted root CID.
 */
function archiveSource(archive: Archive, cid: string): Source {
  const session = crypto.randomUUID()
  const files = new Map<string, TreeEntry>()
  for (const entry of archive.list())
    files.set(entry.path, {
      path: entry.path,
      kind: entry.directory ? 'directory' : 'file',
      size: entry.size,
    })
  sessions.set(session, (request) => serve(archive, files, request))
  window.addEventListener('pagehide', () => archive.close(), { once: true })
  const inner = (path: readonly string[]): string =>
    archive.kind === 'file' ? archive.name : [archive.name, ...path].join('/')
  const stat = async (path: readonly string[]): Promise<Stat> => {
    const key = inner(path)
    const entry = files.get(key)
    if (entry == null) throw new AppError('not-found', 'Nothing at this path')
    if (entry.kind === 'directory')
      return {
        cid,
        kind: 'directory',
        size: 0,
        index: files.get(`${key}/index.html`)?.kind === 'file',
      }
    const type = typeFromName(key) ?? (await sniff(archive, key, entry.size))
    return { cid, kind: 'file', size: entry.size, type }
  }
  const rootEntry = files.get(archive.name)
  const root: Stat =
    archive.kind === 'directory'
      ? {
          cid,
          kind: 'directory',
          size: 0,
          index: files.get(`${archive.name}/index.html`)?.kind === 'file',
        }
      : {
          cid,
          kind: 'file',
          size: rootEntry?.size ?? 0,
          type: typeFromName(archive.name) ?? 'application/octet-stream',
        }
  const prefix = `${archive.name}/`
  return {
    encrypted: true,
    title: archive.name,
    cid,
    root,
    stat,
    tree(onEntries) {
      const entries = [...files.values()]
        .filter((entry) => entry.path.startsWith(prefix))
        .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }))
      if (entries.length > 0) onEntries(entries)
      return Promise.resolve({ truncated: false })
    },
    url: (path, directory = false) =>
      `${ENCRYPTED_PREFIX}${session}/${inner(path).split('/').map(encodeURIComponent).join('/')}${directory ? '/' : ''}`,
    pageUrl: () => undefined,
    remoteImages: false,
  }
}

/** A card in the middle of the page. */
function card(app: HTMLElement, ...children: (Node | string | false)[]): void {
  app.replaceChildren(
    h('main', { class: 'center' }, h('div', { class: 'notice' }, ...children))
  )
}

/** A message for a failed decryption that names nothing from inside the envelope. */
function failure(error: unknown): string {
  const code = errorCode(error)
  if (
    code === 'wrong-key-or-modified' ||
    code === 'unwrap-failed' ||
    code === 'wrong-access-key'
  )
    return 'That key does not open this share. Check that you copied all of it.'
  if (code === 'expired') return 'This share has expired.'
  if (code === 'format-1')
    return 'This share uses an older format that this viewer cannot read.'
  return error instanceof Error
    ? error.message
    : 'The share could not be opened'
}

/**
 * Fetch the envelope, decrypt its metadata, and open the file browser.
 *
 * @param app - The element to fill.
 * @param share - The parsed share link.
 * @param accessKey - The Access key, for a restricted link.
 */
async function unlock(
  app: HTMLElement,
  share: ParsedShare,
  accessKey?: string
): Promise<void> {
  card(
    app,
    h('div', { class: 'spinner' }),
    h('p', {}, 'Fetching and decrypting…')
  )
  const key = shareKey(share, accessKey)
  let root = await statPath([])
  // An upload made as a folder holds its envelope under a fixed name.
  let url = '/'
  if (root.kind === 'directory') {
    root = await statPath([ENCRYPTED_FILE_NAME])
    url = `/${ENCRYPTED_FILE_NAME}`
  }
  const source = await envelopeSource(url, root.size)
  const archive = await openArchive(source, shareKeyResolver(share, key))
  const { openExplorer } = await import('./explorer.ts')
  await openExplorer(app, archiveSource(archive, share.rootCid.toString()), [])
}

/** Ask for the Access key of a restricted link. */
function askAccessKey(
  app: HTMLElement,
  share: ParsedShare,
  note?: string
): void {
  const input = h('input', {
    type: 'password',
    name: 'access-key',
    placeholder: 'fak1_…',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Access key',
  })
  const problem = h('p', { class: 'problem', role: 'alert' }, note ?? '')
  const form = h(
    'form',
    {
      class: 'ask',
      onsubmit: (event: Event) => {
        event.preventDefault()
        const value = input.value.trim()
        if (value === '') return
        unlock(app, share, value).catch((error: unknown) => {
          askAccessKey(app, share, failure(error))
        })
      },
    },
    input,
    h('button', { class: 'button primary', type: 'submit' }, 'Unlock')
  )
  card(
    app,
    icon(ICONS.lock, 28),
    h('h1', {}, 'This share needs its Access key'),
    h(
      'p',
      {},
      'The sender has it. It starts with fak1_ and travels apart from the link.'
    ),
    form,
    problem
  )
  input.focus()
}

/**
 * Open the share link in the address bar.
 *
 * @param app - The element to fill.
 * @param cid - This origin's root CID.
 */
export async function openShareFromLocation(
  app: HTMLElement,
  cid: CID
): Promise<void> {
  let share: ParsedShare
  try {
    share = parseShareLink(location.href)
  } catch (error) {
    card(
      app,
      h('h1', {}, 'This share link is not complete'),
      h(
        'p',
        {},
        error instanceof Error ? error.message : 'Copy the link again.'
      )
    )
    return
  }
  if (!share.rootCid.equals(cid)) {
    // The link names other content. Its own origin opens it.
    const base = parseSiteHost(location.host)?.base ?? location.host
    location.replace(
      contentUrl(share.rootCid, base, location.protocol, `/${location.hash}`)
    )
    return
  }
  if (share.accessKey == null) {
    const removed =
      (history.state as { keyRemoved?: unknown } | null)?.keyRemoved === true
    askAccessKey(app, share, removed ? KEY_REMOVED : undefined)
    return
  }
  // Before any request: a reload or a copy of the address no longer carries the key.
  history.replaceState(
    { keyRemoved: true },
    '',
    location.href.replace(/&k=[^&]*/, '')
  )
  try {
    await unlock(app, share)
  } catch (error) {
    if (error instanceof AppError) throw error
    card(
      app,
      h('h1', {}, 'This share did not open'),
      h('p', {}, failure(error))
    )
  }
}

/**
 * Stored content that is an encrypted envelope, opened without its share
 * link: ask for the link.
 *
 * @param app - The element to fill.
 * @param cid - This origin's root CID.
 */
export function showUnlock(app: HTMLElement, cid: CID): void {
  const input = h('input', {
    type: 'text',
    name: 'share-link',
    placeholder: 'https://filecoin.page/#v1/…',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'Share link',
  })
  const problem = h('p', { class: 'problem', role: 'alert' }, '')
  const form = h(
    'form',
    {
      class: 'ask',
      onsubmit: (event: Event) => {
        event.preventDefault()
        try {
          const share = parseShareLink(input.value)
          if (!share.rootCid.equals(cid)) {
            problem.textContent = 'That link is for other content.'
            return
          }
          const text = input.value.replace(/\s+/g, '')
          location.hash = text.slice(text.indexOf('#'))
          void openShareFromLocation(app, cid)
        } catch (error) {
          problem.textContent =
            error instanceof Error ? error.message : 'Not a share link'
        }
      },
    },
    input,
    h('button', { class: 'button primary', type: 'submit' }, 'Open')
  )
  card(
    app,
    icon(ICONS.lock, 28),
    h('h1', {}, 'This content is encrypted'),
    h(
      'p',
      {},
      'Paste its share link to read it. Decryption happens in this browser.'
    ),
    form,
    problem,
    h(
      'a',
      {
        class: 'button',
        href: '/?download=true',
        download: ENCRYPTED_FILE_NAME,
      },
      icon(ICONS.download),
      'Download encrypted file'
    )
  )
  input.focus()
}
