import { useEffect, useRef, useState } from 'react'
import { NoPreview, type ViewProps } from './shared.tsx'

/**
 * Video and audio in the browser's own player. The service worker answers
 * its range requests, so playback starts before the download ends and a
 * seek fetches only the bytes it needs.
 */
export default function MediaView({ stat, url, name, saveAs }: ViewProps) {
  const video = (stat.type ?? '').startsWith('video/')
  const player = useRef<HTMLVideoElement & HTMLAudioElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const element = player.current
    if (element == null) return
    // Space toggles playback when the player itself does not have focus.
    const onKey = (event: KeyboardEvent): void => {
      if (event.code !== 'Space' || event.target instanceof HTMLMediaElement)
        return
      // The file tree's search box sits in a shadow root, where `event.target` is the host
      // element. The composed path names the element that has the key.
      if (
        event
          .composedPath()
          .some(
            (target) =>
              target instanceof HTMLElement &&
              (target.matches('button, a, input, textarea, select') ||
                target.isContentEditable)
          )
      )
        return
      event.preventDefault()
      if (element.paused) void element.play()
      else element.pause()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      // Stop the download of a file that is no longer shown.
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }, [])

  if (failed)
    return (
      <NoPreview name={saveAs ?? name} title={name} url={url}>
        This browser cannot play this file. Download it instead.
      </NoPreview>
    )
  const shared = {
    ref: player,
    src: url,
    controls: true,
    preload: 'metadata',
    onError: () => setFailed(true),
  } as const
  return (
    <div className="grid size-full place-items-center bg-sunken">
      {video ? (
        <video
          {...shared}
          className="max-h-full max-w-full bg-black"
          playsInline
        />
      ) : (
        <audio {...shared} className="w-[min(35rem,90%)]" />
      )}
    </div>
  )
}
