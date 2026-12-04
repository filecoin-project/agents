import type { ViewProps } from './shared.tsx'

/**
 * A web page in a frame: an HTML file, or a folder's `index.html`.
 *
 * Stored content runs its scripts. The frame is same-origin, because the
 * service worker answers only pages it controls, and that gives the page
 * nothing it would not have in a tab of its own: each root CID is an origin
 * to itself.
 *
 * A decrypted page runs no script. A script in a same-origin frame could
 * reach this viewer and, through it, make requests to other sites, which
 * would tell them who opened the share. The service worker sends the same
 * rule with every decrypted response.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox
 */
export default function FrameView({ url, name, source }: ViewProps) {
  return (
    <iframe
      className="block size-full border-0 bg-white"
      referrerPolicy="no-referrer"
      sandbox={
        source.encrypted
          ? 'allow-same-origin'
          : 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads'
      }
      src={url}
      title={name}
    />
  )
}
