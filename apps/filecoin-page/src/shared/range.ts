/**
 * HTTP byte ranges, read the same way for stored and decrypted files.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-14.2
 * @module
 */

/** An inclusive byte range from a `Range` header: `bytes=a-b`, `bytes=a-`, or `bytes=-n`. */
export type ByteRange =
  | { first: number; last: number | undefined }
  | { suffix: number }

/**
 * Parse a `Range` header with one range. Returns `undefined` for a header
 * that is absent, malformed, asks for several ranges, or holds a number too
 * large to count bytes with: the response is then the whole file, as HTTP
 * allows.
 *
 * @param header - The header's value.
 */
export function parseRange(header: string | null): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? '')
  if (match == null) return undefined
  const first = match[1] === '' ? undefined : Number(match[1])
  const last = match[2] === '' ? undefined : Number(match[2])
  if (
    (first != null && !Number.isSafeInteger(first)) ||
    (last != null && !Number.isSafeInteger(last))
  )
    return undefined
  if (first == null) return last == null ? undefined : { suffix: last }
  if (last != null && last < first) return undefined
  return { first, last }
}

/** The bytes of a file that a request selects. */
export interface Selection {
  /** The first byte. */
  start: number
  /** One past the last byte. */
  end: number
  /** Whether a range picked the bytes, so the answer is a 206 with `Content-Range`. */
  partial: boolean
}

/**
 * The bytes of a file a range selects. Returns `undefined` when no byte
 * satisfies the range, which HTTP answers with 416: it starts past the end
 * of the file, or it is a suffix of zero bytes. An empty file has no
 * satisfiable range, so it is answered whole.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-14.1.2
 *
 * @param range - The parsed range, or `undefined` for the whole file.
 * @param size - The file's size.
 */
export function resolveRange(
  range: ByteRange | undefined,
  size: number
): Selection | undefined {
  if (range == null || size === 0)
    return { start: 0, end: size, partial: false }
  if ('suffix' in range) {
    if (range.suffix === 0) return undefined
    return { start: Math.max(0, size - range.suffix), end: size, partial: true }
  }
  if (range.first >= size) return undefined
  return {
    start: range.first,
    end: Math.min(size, (range.last ?? size - 1) + 1),
    partial: true,
  }
}
