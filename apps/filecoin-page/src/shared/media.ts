/**
 * Content types and viewer kinds. The type comes from the file name first,
 * then from the first bytes, so a file with no extension still opens in the
 * right viewer.
 *
 * @module
 */

/** Which viewer opens a file. */
export type ViewerKind =
  | 'html'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'markdown'
  | 'code'
  | 'binary'

/** Extensions that map to a content type other than `text/plain`. */
const TYPES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  webmanifest: 'application/manifest+json',
  wasm: 'application/wasm',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  apng: 'image/apng',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mdx: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  car: 'application/vnd.ipld.car',
  epub: 'application/epub+zip',
}

/** Extensions of source and text files that the code viewer opens. */
const TEXT_EXTENSIONS = new Set(
  'ts tsx jsx mts cts vue svelte astro py rb go rs java kt kts swift c h cc cpp hpp cs php pl lua r dart scala clj ex exs erl hs ml elm zig nim sol move cairo sh bash zsh fish ps1 bat sql graphql gql proto toml yaml yml ini cfg conf env lock log tex rst adoc org diff patch gradle cmake make mk dockerfile tf hcl nix vim el lisp scm wat asm s gitignore gitattributes editorconfig npmrc prettierrc eslintrc babelrc'.split(
    ' '
  )
)

/** File names with no extension that hold text. */
const TEXT_NAMES = new Set(
  'dockerfile makefile license licence readme changelog authors notice copying gemfile rakefile procfile justfile caddyfile codeowners'.split(
    ' '
  )
)

/**
 * The extension of a file name in lowercase, or the whole name for a dotfile
 * such as `.gitignore`. Empty when the name has no dot.
 *
 * @param name - The file name.
 */
export function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/**
 * The content type a file name implies, or `undefined` when the name says
 * nothing.
 *
 * @param name - The file name.
 */
export function typeFromName(name: string): string | undefined {
  const ext = extension(name)
  // `TYPES` is a plain object, and a name such as `x.constructor` would read what every object inherits.
  const known = Object.hasOwn(TYPES, ext) ? TYPES[ext] : undefined
  if (known != null) return known
  if (TEXT_EXTENSIONS.has(ext) || TEXT_NAMES.has(name.toLowerCase()))
    return 'text/plain'
  return undefined
}

/** True when `bytes` starts with the ASCII `text` at `offset`. */
const has = (bytes: Uint8Array, text: string, offset = 0): boolean => {
  if (bytes.length < offset + text.length) return false
  for (let i = 0; i < text.length; i++)
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  return true
}

/** The FEE envelope's `typ` header value, which every envelope carries in its first bytes. */
const FEE_TYPE = 'application/vnd.filecoin-encryption+cose'

/**
 * True when a file's first bytes look like a Filecoin Encryption Envelope:
 * a CBOR array whose protected header names the FEE type. It is a cheap
 * guess that picks the unlock screen. The encryption package checks the
 * envelope for real before it reads a key.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope
 *
 * @param head - The file's first bytes. 256 are enough.
 */
export function looksEncrypted(head: Uint8Array): boolean {
  const limit = Math.min(head.length, 256) - FEE_TYPE.length
  for (let i = 0; i <= limit; i++) if (has(head, FEE_TYPE, i)) return true
  return false
}

/**
 * The content type the first bytes of a file imply. Text that decodes as
 * UTF-8 with no control characters is `text/plain`. Anything else is
 * `application/octet-stream`.
 *
 * @see https://mimesniff.spec.whatwg.org/
 *
 * @param head - The file's first bytes. 512 are enough.
 */
export function typeFromBytes(head: Uint8Array): string {
  if (has(head, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (has(head, '\xff\xd8\xff')) return 'image/jpeg'
  if (has(head, 'GIF87a') || has(head, 'GIF89a')) return 'image/gif'
  if (has(head, 'RIFF') && has(head, 'WEBP', 8)) return 'image/webp'
  if (has(head, 'RIFF') && has(head, 'WAVE', 8)) return 'audio/wav'
  if (has(head, '%PDF-')) return 'application/pdf'
  if (has(head, 'ftyp', 4))
    return has(head, 'avif', 8) ? 'image/avif' : 'video/mp4'
  if (has(head, '\x1aE\xdf\xa3')) return 'video/webm'
  if (has(head, 'OggS')) return 'audio/ogg'
  if (
    has(head, 'ID3') ||
    (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0)
  )
    return 'audio/mpeg'
  if (has(head, 'fLaC')) return 'audio/flac'
  if (has(head, 'PK\x03\x04')) return 'application/zip'
  if (has(head, '\0asm')) return 'application/wasm'
  if (has(head, '\x1f\x8b')) return 'application/gzip'
  let text: string
  try {
    // A sniff window can end inside a character. A streaming decode keeps the cut one back and does not fail on it.
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, {
      stream: true,
    })
  } catch {
    return 'application/octet-stream'
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters mark a binary file
  if (/[\x00-\x08\x0e-\x1a\x1c-\x1f]/.test(text))
    return 'application/octet-stream'
  const start = text.trimStart().slice(0, 64).toLowerCase()
  if (start.startsWith('<!doctype html') || start.startsWith('<html'))
    return 'text/html'
  if (
    start.startsWith('<svg') ||
    (start.startsWith('<?xml') && text.includes('<svg'))
  )
    return 'image/svg+xml'
  return 'text/plain'
}

/**
 * The viewer that opens a content type.
 *
 * @param type - The content type, without parameters.
 */
export function viewerKind(type: string): ViewerKind {
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html'
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type === 'application/pdf') return 'pdf'
  if (type === 'text/markdown') return 'markdown'
  if (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/xml' ||
    type === 'application/manifest+json'
  )
    return 'code'
  return 'binary'
}

/**
 * The `Content-Type` header for a type: text types get `charset=utf-8`.
 *
 * @param type - The content type, without parameters.
 */
export function contentTypeHeader(type: string): string {
  return type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/xml' ||
    type === 'image/svg+xml'
    ? `${type}; charset=utf-8`
    : type
}
