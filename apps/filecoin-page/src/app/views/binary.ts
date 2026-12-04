import { formatBytes, h, ICONS, icon } from '../dom.ts'
import type { View } from '../explorer.ts'

/** A file no viewer opens: its size, its CID, and a download button. */
export const binaryView: View = ({ pane, stat, name, url, source }) => {
  pane.append(
    h(
      'div',
      { class: 'notice quiet' },
      icon(ICONS.files, 28),
      h('h2', {}, name),
      h('p', {}, `${formatBytes(stat.size)} · no preview for this type`),
      !source.encrypted && h('p', { class: 'mono small' }, stat.cid),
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
