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
 * that is absent, malformed, or asks for several ranges: the response is
 * then the whole file, as HTTP allows.
 *
 * @param header - The header's value.
 */
export function parseRange(header: string | null): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
  if (match == null) return undefined
  const [, first, last] = match
  if (first === '') return last === '' ? undefined : { suffix: Number(last) }
  if (last !== '' && Number(last) < Number(first)) return undefined
  return { first: Number(first), last: last === '' ? undefined : Number(last) }
}

/**
 * The bytes of a file a range selects, as a start and an exclusive end.
 * Returns `undefined` when the range starts past the end of the file, which
 * HTTP answers with 416.
 *
 * @param range - The parsed range, or `undefined` for the whole file.
 * @param size - The file's size.
 */
export function resolveRange(
  range: ByteRange | undefined,
  size: number
): { start: number; end: number } | undefined {
  if (range == null || size === 0) return { start: 0, end: size }
  if ('suffix' in range)
    return { start: Math.max(0, size - range.suffix), end: size }
  if (range.first >= size) return undefined
  return {
    start: range.first,
    end: Math.min(size, (range.last ?? size - 1) + 1),
  }
}
