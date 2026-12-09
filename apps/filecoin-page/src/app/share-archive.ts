/**
 * Decrypting an encrypted upload in the browser and serving its files to the
 * service worker. Loaded lazily by `encrypted.tsx` so the locked prompt screen
 * does not download FEE, Keysmith, or crypto code until a share is opened.
 *
 * @see https://github.com/filecoin-project/agents/tree/main/packages/encryption
 * @module
 */

import { type Archive, openArchive } from '@filecoin-project/encryption/archive'
import { errorCode } from '@filecoin-project/encryption/errors'
import {
  type ParsedShare,
  shareKey,
  shareKeyResolver,
} from '@filecoin-project/encryption/share'
import { ENCRYPTED_FILE_NAME } from '@filecoin-project/encryption/utils'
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
import { cachedEnvelopeSource, type EnvelopeSource } from './envelope-source.ts'
import { sessions } from './main.ts'
import type { Source } from './source.ts'
import { AppError, statPath } from './sw-client.ts'

/**
 * The envelope of this origin's root CID as a random-access source. The first
 * 256 KiB are fetched once and kept, so opening an archive costs one request.
 *
 * @param url - The envelope's URL on this origin.
 * @param size - The envelope's size in bytes.
 */
async function envelopeSource(
  url: string,
  size: number
): Promise<EnvelopeSource> {
  const { source } = await cachedEnvelopeSource(
    size,
    async (offset, length, signal) => {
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
      if (response.body == null)
        throw new AppError('unavailable', 'The response has no body')
      return response.body
    }
  )
  return source
}

/** Answer a read with a failure, and let go of its port. */
function fail(
  port: MessagePort,
  status: number,
  message: string,
  size?: number
): void {
  const head: ReadHead =
    size == null
      ? { ok: false, status, message }
      : { ok: false, status, message, size }
  port.postMessage(head)
  port.close()
}

/** Serve one read of a decrypted file to the service worker. */
function serve(
  archive: Archive,
  files: Map<string, TreeEntry>,
  request: ReadRequest
): void {
  let path = request.path.join('/')
  // The worker redirects a folder's URL to one that ends with a slash, so it is told this is a folder.
  const directory = files.get(path)?.kind === 'directory'
  if (directory) path = `${path}/index.html`
  const entry = files.get(path)
  if (entry == null || entry.kind !== 'file') {
    fail(request.port, 404, 'Not found')
    return
  }
  send(archive, request.port, path, entry, request.range, directory)
}

/** Send a decrypted file, or the part of it a range asks for, one chunk for each pull. */
function send(
  archive: Archive,
  port: MessagePort,
  path: string,
  entry: TreeEntry,
  rangeHeader: string | null,
  directory: boolean
): void {
  const range = resolveRange(parseRange(rangeHeader), entry.size)
  if (range == null) {
    fail(port, 416, 'No byte of the file is in the range', entry.size)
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
    // Opening can fail at once, as on a closed archive. That is an error reply too.
    new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) =>
      resolve(open().read())
    )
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
  // A name without an extension says nothing, so the type comes from the first bytes, as `stat` reads it.
  const named = typeFromName(path)
  const type =
    named == null
      ? sniff(archive, path, entry.size).catch(() => 'application/octet-stream')
      : Promise.resolve(named)
  void type.then((found) =>
    port.postMessage({
      ok: true,
      type: found,
      size: entry.size,
      start: range.start,
      end: range.end,
      partial: range.partial,
      directory,
    } satisfies ReadHead)
  )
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
async function archiveSource(archive: Archive, cid: string): Promise<Source> {
  const session = crypto.randomUUID()
  const files = new Map<string, TreeEntry>()
  for (const entry of archive.list())
    files.set(entry.path, {
      path: entry.path,
      kind: entry.directory ? 'directory' : 'file',
      size: entry.size,
    })
  sessions.set(session, (request) => serve(archive, files, request))
  window.addEventListener(
    'pagehide',
    () => {
      // The session goes with the archive, so no read is answered from a closed one.
      sessions.delete(session)
      archive.close()
    },
    { once: true }
  )
  // A page restored from the back-forward cache has no archive. A reload asks for the key again.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload()
  })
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
          // A name without an extension says nothing, so the first bytes decide, as they do for any other file.
          type:
            typeFromName(archive.name) ??
            (await sniff(archive, archive.name, rootEntry?.size ?? 0).catch(
              () => 'application/octet-stream'
            )),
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

/**
 * Fetch the envelope, decrypt its metadata, and return a {@link Source} that
 * serves decrypted files to the service worker.
 *
 * @param share - The parsed share link.
 * @param accessKey - The Access key, for a restricted link.
 */
export async function openShareArchive(
  share: ParsedShare,
  accessKey?: string
): Promise<Source> {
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
  return await archiveSource(archive, share.rootCid.toString())
}

/**
 * A message for a failed decryption that names nothing from inside the envelope.
 *
 * @param error - Any thrown error from opening or decrypting the share.
 */
export function shareFailure(error: unknown): string {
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
