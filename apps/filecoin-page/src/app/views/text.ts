import { formatBytes, h, ICONS, icon } from '../dom.ts'
import type { ViewContext } from '../explorer.ts'

/** The largest file the code and Markdown viewers load. A larger file is offered as a download. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024

/**
 * Load a file as text for a viewer. A file over {@link MAX_TEXT_BYTES} is
 * not loaded: the pane gets a download card, and the function returns
 * `undefined`.
 *
 * @param context - The viewer's context.
 */
export async function loadText(
  context: ViewContext
): Promise<string | undefined> {
  const { pane, stat, url, name, signal } = context
  if (stat.size > MAX_TEXT_BYTES) {
    pane.append(
      h(
        'div',
        { class: 'notice quiet' },
        icon(ICONS.files, 28),
        h('p', {}, `${formatBytes(stat.size)} is too large to show as text.`),
        h(
          'a',
          { class: 'button primary', href: url, download: name },
          icon(ICONS.download),
          'Download'
        )
      )
    )
    return undefined
  }
  const response = await fetch(url, { signal })
  if (!response.ok)
    throw new Error((await response.text()) || 'The file could not be read')
  return await response.text()
}
