/**
 * The React side of the app. `main.ts` loads this module apart from the
 * shell, so a stored web page's first visit never waits for React or the
 * stylesheet.
 *
 * @module
 */

import '../styles.css'
import { type Cid, toCidV1 } from '@filecoin-project/unixfs/cid'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Wordmark } from '@/components/logo'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { HELP_PATH, parseSiteHost, UNLOCK_PATH } from '../shared/address.ts'

let root: Root | undefined

/**
 * Draw a screen in `#app`, in place of the loading mark or the last screen.
 *
 * @param screen - The screen.
 * @see https://react.dev/reference/react-dom/client/createRoot
 */
export function mount(screen: ReactNode): void {
  root ??= createRoot(document.getElementById('app') as HTMLElement)
  // The first tooltip waits, so a pointer crossing the bar opens none. The next one opens at once.
  root.render(<TooltipProvider delay={400}>{screen}</TooltipProvider>)
}

/** The apex of this site, where the home page is: `https://filecoin.page/`. */
export function homeUrl(): string {
  const base = parseSiteHost(location.host)?.base ?? location.host
  return `${location.protocol}//${base}/`
}

/**
 * The help page, which lives on the apex: `https://filecoin.page/help`.
 *
 * @param section - The id of a section to open at, such as `pieces`.
 */
export function helpUrl(section?: string): string {
  return `${homeUrl().slice(0, -1)}${HELP_PATH}${section == null ? '' : `#${section}`}`
}

/**
 * The apex page that opens an encrypted upload with its owner's wallet:
 * `https://filecoin.page/unlock/{cid}`.
 *
 * @param cid - The upload's root CID.
 */
export function unlockUrl(cid: Cid): string {
  return `${homeUrl().slice(0, -1)}${UNLOCK_PATH}/${toCidV1(cid).toString()}`
}

/**
 * A screen that is not the file browser: the name at the top left, a link
 * to the help page at the top right, and one column of content.
 *
 * @param props.center - Put the content in the middle of the page, for a single card or a notice.
 * @param props.help - Whether the screen is the help page, which the link in the header then marks as current.
 */
export function Page(props: {
  center?: boolean
  help?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <div className="flex min-h-full flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between px-5 sm:px-8">
        <a
          className="-mx-2 rounded-lg px-2 py-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          href={homeUrl()}
        >
          <Wordmark />
        </a>
        <a
          aria-current={props.help === true ? 'page' : undefined}
          className="-mx-2 rounded-lg px-2 py-1.5 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 aria-[current=page]:text-foreground"
          data-help-link
          href={helpUrl()}
        >
          Help
        </a>
      </header>
      <main
        className={cn(
          'fp-enter flex flex-1 flex-col px-5 sm:px-8',
          props.center === true && 'items-center justify-center pb-24',
          props.className
        )}
      >
        {props.children}
      </main>
    </div>
  )
}
