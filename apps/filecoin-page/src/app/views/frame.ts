import { h } from '../dom.ts'
import type { View } from '../explorer.ts'

/**
 * A web page in a frame: an HTML file, or a folder's `index.html`. The
 * frame is same-origin, because the service worker answers only pages it
 * controls. That is safe here: each root CID and each share has an origin
 * of its own, so a page can reach nothing but the content it came with.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox
 */
export const frameView: View = ({ pane, url, name }) => {
  pane.append(
    h('iframe', {
      src: url,
      title: name,
      sandbox:
        'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads',
      referrerpolicy: 'no-referrer',
    })
  )
  return undefined
}
