/**
 * The few DOM helpers the app needs in place of a framework. The shell must
 * stay small: on a first visit it is all that loads before the content.
 *
 * @module
 */

/** A child of {@link h}: a node, text, or nothing. */
export type Child = Node | string | null | undefined | false

/**
 * Create an element. A key that starts with `on` adds an event listener,
 * `class` sets the class name, and any other key sets an attribute.
 *
 * @param tag - The tag name.
 * @param props - Attributes and listeners.
 * @param children - Child nodes and text.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue
    if (key.startsWith('on') && typeof value === 'function')
      element.addEventListener(key.slice(2), value as EventListener)
    else if (key === 'class') element.className = String(value)
    else element.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of children)
    if (child != null && child !== false) element.append(child)
  return element
}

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

/** An inline SVG icon from a path. */
export function icon(path: string, size = 16): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  shape.setAttribute('d', path)
  svg.append(shape)
  return svg
}

/** Icon paths, drawn on a 24 by 24 grid. */
export const ICONS = {
  download: 'M12 4v11m0 0-4-4m4 4 4-4M5 19h14',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  shield: 'M12 3 5 6v6c0 4 3 7.5 7 9 4-1.500 7-5 7-9V6zM9 12l2 2 4-4',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z',
  external: 'M14 5h5v5M19 5l-8 8M11 7H6v11h11v-5',
  files: 'M4 6h6l2 2h8v10H4z',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  menu: 'M4 7h16M4 12h16M4 17h16',
} as const
