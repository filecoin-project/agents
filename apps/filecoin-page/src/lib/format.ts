/**
 * A file size for people: `1.4 MB`.
 *
 * @param bytes - The size in bytes.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  const units = ['kB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = -1
  do {
    value /= 1000
    unit++
  } while (value >= 1000 && unit < units.length - 1)
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

/**
 * A long identifier cut in the middle: `bafybei…x7re`.
 *
 * @param text - The identifier.
 * @param keep - Characters kept at each end.
 */
export function shorten(text: string, keep = 8): string {
  return text.length <= keep * 2 + 1
    ? text
    : `${text.slice(0, keep)}…${text.slice(-keep)}`
}
