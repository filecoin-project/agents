import { h } from '../dom.ts'
import type { View } from '../explorer.ts'

/**
 * Video and audio in the browser's own player. The service worker answers
 * its range requests, so playback starts before the download ends and a
 * seek fetches only the bytes it needs.
 */
export const mediaView: View = ({ pane, stat, url }) => {
  const video = (stat.type ?? '').startsWith('video/')
  const player = h(video ? 'video' : 'audio', {
    src: url,
    controls: true,
    preload: 'metadata',
    playsinline: true,
  })
  player.addEventListener('error', () => {
    pane.replaceChildren(
      h(
        'div',
        { class: 'notice quiet' },
        h('p', {}, 'This browser cannot play this file. Download it instead.')
      )
    )
  })
  pane.append(player)
  // Space toggles playback when the player itself does not have focus.
  const onKey = (event: KeyboardEvent): void => {
    if (event.code !== 'Space' || event.target instanceof HTMLMediaElement)
      return
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('button, a, input')
    )
      return
    event.preventDefault()
    if (player.paused) void player.play()
    else player.pause()
  }
  document.addEventListener('keydown', onKey)
  return () => {
    document.removeEventListener('keydown', onKey)
    player.pause()
    player.removeAttribute('src')
    player.load()
  }
}
