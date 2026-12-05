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
import { Download, LockKeyhole, Wallet } from 'lucide-react'
import type { CID } from 'multiformats/cid'
import { type FormEvent, type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Field, FieldError } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { contentUrl, parseSiteHost, pathSegments } from '../shared/address.ts'
import { typeFromBytes, typeFromName } from '../shared/media.ts'
import {
  ENCRYPTED_PREFIX,
  type ReadChunk,
  type ReadHead,
  type ReadRequest,
  SHARE_PATH,
  type Stat,
  type TreeEntry,
} from '../shared/protocol.ts'
import { parseRange, resolveRange } from '../shared/range.ts'
import {
  canonicalLocation,
  MAX_REDIRECTS_BYTES,
  matchRedirects,
  parseRedirects,
  REDIRECTS_FILE,
  type RedirectMatch,
  type RedirectRule,
  RedirectsError,
} from '../shared/redirects.ts'
import { sessions } from './main.ts'
import type { Source } from './source.ts'
import { AppError, statPath } from './sw-client.ts'
import { mount, Page, unlockUrl } from './ui.tsx'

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

/** A decrypted folder: its archive, its files by path, its share session, and its `_redirects` rules. */
interface Share {
  archive: Archive
  files: Map<string, TreeEntry>
  session: string
  /** The rules of the folder's `_redirects`, read at the first path that names nothing. */
  rules: () => Promise<RedirectRule[] | undefined>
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
function serve(share: Share, request: ReadRequest): void {
  const { files } = share
  let path = request.path.join('/')
  // The worker redirects a folder's URL to one that ends with a slash, so it is told this is a folder.
  const directory = files.get(path)?.kind === 'directory'
  if (directory) path = `${path}/index.html`
  const entry = files.get(path)
  // A folder without an index.html exists, so no rule applies to it.
  if (directory && entry?.kind !== 'file') {
    fail(request.port, 404, 'Not found')
    return
  }
  if (entry == null || entry.kind !== 'file') {
    void serveByRule(share, request)
    return
  }
  send(share.archive, request.port, path, entry, request.range, directory, 200)
}

/**
 * Answer a path that names nothing in a decrypted folder with the folder's
 * `_redirects`, as the service worker does for stored sites. A redirect
 * stays in the share: one that leads elsewhere would tell that site who
 * opened it, so it is a 404.
 *
 * @see https://specs.ipfs.tech/http-gateways/web-redirects-file/
 */
async function serveByRule(share: Share, request: ReadRequest): Promise<void> {
  const { archive, files, session } = share
  const { port } = request
  const [first, ...own] = request.path
  if (archive.kind !== 'directory' || first !== archive.name) {
    fail(port, 404, 'Not found')
    return
  }
  let match: RedirectMatch | undefined
  try {
    const rules = await share.rules()
    match =
      rules == null ? undefined : matchRedirects(rules, own, request.search)
  } catch (error) {
    fail(port, 500, error instanceof Error ? error.message : 'Failed')
    return
  }
  if (match == null) {
    fail(port, 404, 'Not found')
    return
  }
  const root = `${ENCRYPTED_PREFIX}${session}/${encodeURIComponent(archive.name)}`
  if (match.kind === 'redirect') {
    if (!match.location.startsWith('/')) {
      fail(
        port,
        404,
        `A rule of ${REDIRECTS_FILE} leads out of this share, and following it would tell that site who opened the share.`
      )
      return
    }
    let location: string
    try {
      location = `${root}${canonicalLocation(match.location)}`
    } catch {
      fail(
        port,
        404,
        `A rule of ${REDIRECTS_FILE} leads above the root of this share.`
      )
      return
    }
    port.postMessage({
      ok: false,
      status: match.status,
      message: '',
      location,
    } satisfies ReadHead)
    port.close()
    return
  }
  let target: string
  try {
    target = [archive.name, ...pathSegments(match.path)].join('/')
  } catch {
    fail(
      port,
      500,
      `${REDIRECTS_FILE}: the target ${match.path} leaves the site`
    )
    return
  }
  if (files.get(target)?.kind === 'directory') target = `${target}/index.html`
  const entry = files.get(target)
  if (entry == null || entry.kind !== 'file') {
    fail(port, 404, 'Not found')
    return
  }
  // A range applies to the file a rewrite serves. An error page is sent whole.
  send(
    archive,
    port,
    target,
    entry,
    match.status === 200 ? request.range : null,
    false,
    match.status
  )
}

/** Send a decrypted file, or the part of it a range asks for, one chunk for each pull. */
function send(
  archive: Archive,
  port: MessagePort,
  path: string,
  entry: TreeEntry,
  rangeHeader: string | null,
  directory: boolean,
  status: number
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
      ...(status !== 200 && { status }),
    } satisfies ReadHead)
  )
}

/**
 * Read the `_redirects` file of a decrypted folder.
 *
 * @throws {RedirectsError} When the file is not a file, is too large, or does not parse. Its message names the file.
 */
async function loadRules(
  archive: Archive,
  files: Map<string, TreeEntry>
): Promise<RedirectRule[] | undefined> {
  if (archive.kind !== 'directory') return undefined
  const path = `${archive.name}/${REDIRECTS_FILE}`
  const entry = files.get(path)
  if (entry == null) return undefined
  if (entry.kind !== 'file')
    throw new RedirectsError(`${REDIRECTS_FILE} is a folder, not a file`)
  if (entry.size > MAX_REDIRECTS_BYTES)
    throw new RedirectsError(
      `${REDIRECTS_FILE}: the file is ${entry.size} bytes, and the limit is ${MAX_REDIRECTS_BYTES} (64 KiB)`
    )
  const bytes = new Uint8Array(
    await new Response(
      archive.open(path, { offset: 0, length: entry.size })
    ).arrayBuffer()
  )
  try {
    return parseRedirects(bytes)
  } catch (error) {
    if (error instanceof RedirectsError)
      throw new RedirectsError(`${REDIRECTS_FILE}: ${error.message}`)
    throw error
  }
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
  /** The rules of the folder's `_redirects`. A read that fails is tried again by the next path. */
  let rules: Promise<RedirectRule[] | undefined> | undefined
  const readRules = (): Promise<RedirectRule[] | undefined> => {
    rules ??= loadRules(archive, files).catch((error: unknown) => {
      if (!(error instanceof RedirectsError)) rules = undefined
      throw error
    })
    return rules
  }
  sessions.set(session, (request) =>
    serve({ archive, files, session, rules: readRules }, request)
  )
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
 * One question in the middle of the page: what is asked, why, and a form.
 *
 * @param props.title - What the page needs, as its heading.
 * @param props.description - Where to find it.
 * @param props.footer - Another way out, under the form.
 */
function Ask(props: {
  title: string
  description: string
  children?: ReactNode
  footer?: ReactNode
}) {
  return (
    <Page center>
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
            <LockKeyhole className="size-5" />
          </div>
          <CardTitle>
            <h1>{props.title}</h1>
          </CardTitle>
          <CardDescription>{props.description}</CardDescription>
        </CardHeader>
        {props.children != null && <CardContent>{props.children}</CardContent>}
        {props.footer != null && <CardFooter>{props.footer}</CardFooter>}
      </Card>
    </Page>
  )
}

/**
 * A one-field form: the field, its button, and what is wrong with the last
 * answer.
 *
 * @param props.problem - What was wrong with the last answer, or an empty string.
 * @param props.onAnswer - Called with the trimmed text. A returned string is shown as the problem.
 */
function AnswerForm(props: {
  name: string
  label: string
  placeholder: string
  action: string
  secret?: boolean
  problem: string
  onAnswer: (value: string) => string | undefined
}) {
  const [problem, setProblem] = useState(props.problem)
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const value = String(new FormData(event.currentTarget).get(props.name))
    if (value.trim() === '') return
    setProblem(props.onAnswer(value.trim()) ?? '')
  }
  return (
    <form noValidate onSubmit={submit}>
      <Field data-invalid={problem !== '' || undefined}>
        <InputGroup className="h-11 border-input bg-background pr-1">
          <InputGroupInput
            aria-invalid={problem !== '' || undefined}
            aria-label={props.label}
            autoComplete="off"
            autoFocus
            className="pl-4 font-mono placeholder:font-sans"
            name={props.name}
            placeholder={props.placeholder}
            spellCheck={false}
            type={props.secret === true ? 'password' : 'text'}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              className="h-8 px-4"
              size="sm"
              type="submit"
              variant="default"
            >
              {props.action}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        <FieldError>{problem}</FieldError>
      </Field>
    </form>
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
 * @param share - The parsed share link.
 * @param accessKey - The Access key, for a restricted link.
 */
async function unlock(share: ParsedShare, accessKey?: string): Promise<void> {
  mount(
    <Page center>
      <div
        className="flex items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        Fetching and decrypting
      </div>
    </Page>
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
  const { openExplorer } = await import('./explorer.tsx')
  openExplorer(await archiveSource(archive, share.rootCid.toString()), [])
}

/** Ask for the Access key of a restricted link. */
function askAccessKey(share: ParsedShare, note = ''): void {
  mount(
    <Ask
      description="The sender has it. It starts with fak1_ and travels apart from the link."
      // A new key each time, so the form starts over with the new note.
      key={crypto.randomUUID()}
      title="This share needs its Access key"
    >
      <AnswerForm
        action="Unlock"
        label="Access key"
        name="access-key"
        onAnswer={(value) => {
          unlock(share, value).catch((error: unknown) => {
            askAccessKey(share, failure(error))
          })
          return undefined
        }}
        placeholder="fak1_…"
        problem={note}
        secret
      />
    </Ask>
  )
}

/**
 * Open a share link.
 *
 * @param cid - This origin's root CID.
 * @param link - The share link as text. Its key is in this text and not in the address bar.
 */
export async function openShare(cid: CID, link: string): Promise<void> {
  let share: ParsedShare
  try {
    share = parseShareLink(link)
  } catch (error) {
    mount(
      <Ask
        description={
          error instanceof Error ? error.message : 'Copy the link again.'
        }
        title="This share link is not complete"
      />
    )
    return
  }
  if (!share.rootCid.equals(cid)) {
    // The link names other content. Its own origin opens it.
    const base = parseSiteHost(location.host)?.base ?? location.host
    location.replace(
      contentUrl(
        share.rootCid,
        base,
        location.protocol,
        `${SHARE_PATH}${link.slice(link.indexOf('#'))}`
      )
    )
    return
  }
  if (share.accessKey == null) {
    const removed =
      (history.state as { keyRemoved?: unknown } | null)?.keyRemoved === true
    askAccessKey(share, removed ? KEY_REMOVED : '')
    return
  }
  try {
    await unlock(share)
  } catch (error) {
    if (error instanceof AppError) throw error
    mount(<Ask description={failure(error)} title="This share did not open" />)
  }
}

/**
 * Stored content that is an encrypted envelope, opened without its share
 * link: ask for the link.
 *
 * @param cid - This origin's root CID.
 * @param envelopePath - Where the envelope is: the root, or a file in the root folder.
 */
export function showUnlock(
  cid: CID,
  envelopePath = '/',
  options: { wallet?: boolean } = {}
): void {
  mount(
    <Ask
      description="Paste its share link to read it. Decryption happens in this browser."
      footer={
        <div className="flex flex-wrap gap-2">
          {options.wallet === true && (
            <Button
              data-open-with-wallet
              nativeButton={false}
              render={<a href={unlockUrl(cid)} />}
              variant="outline"
            >
              <Wallet data-icon="inline-start" />
              Open with your wallet
            </Button>
          )}
          <Button
            nativeButton={false}
            render={
              // No `download` attribute: such a request would go past the service worker.
              <a
                href={`${envelopePath}?download=true&filename=${ENCRYPTED_FILE_NAME}`}
              />
            }
            variant="ghost"
          >
            <Download data-icon="inline-start" />
            Download encrypted file
          </Button>
        </div>
      }
      title="This content is encrypted"
    >
      <AnswerForm
        action="Open"
        label="Share link"
        name="share-link"
        onAnswer={(value) => {
          try {
            const share = parseShareLink(value)
            if (!share.rootCid.equals(cid))
              return 'That link is for other content.'
            // The pasted link goes to the reader as text. Its key never enters the address bar.
            openShare(cid, value.replace(/\s+/g, '')).catch(
              (error: unknown) => {
                void import('./error.tsx').then(({ showError }) =>
                  showError(error)
                )
              }
            )
            return undefined
          } catch (error) {
            return error instanceof Error ? error.message : 'Not a share link'
          }
        }}
        placeholder="https://filecoin.page/#v1/…"
        problem=""
      />
    </Ask>
  )
}
