/**
 * The React side of the app. `main.ts` loads this module only when a screen
 * must be drawn, so a stored web page's first visit pays for neither React
 * nor the stylesheet.
 *
 * @module
 */

import '../styles.css'
import type { ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Wordmark } from '@/components/logo'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { parseSiteHost } from '../shared/address.ts'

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
 * A screen that is not the file browser: the name at the top left, and one
 * column of content.
 *
 * @param props.center - Put the content in the middle of the page, for a single card or a notice.
 */
export function Page(props: {
  center?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <div className="flex min-h-full flex-col">
      <header className="flex h-14 shrink-0 items-center px-5 sm:px-8">
        <a
          className="-mx-2 rounded-lg px-2 py-1.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          href={homeUrl()}
        >
          <Wordmark />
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
