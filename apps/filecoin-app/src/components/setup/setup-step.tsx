import { Accordion } from '@base-ui/react/accordion'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

/** How far a setup step has got. */
export type StepTone = 'done' | 'todo' | 'waiting' | 'problem'

/** A review step that keeps its status visible when the form is closed.
 * @see https://base-ui.com/react/components/accordion
 */
export function SetupStep(props: {
  number: number
  title: string
  description: ReactNode
  status: { tone: StepTone; label: ReactNode }
  children?: ReactNode
}) {
  const { tone, label } = props.status
  return (
    <Accordion.Item className="group/step" value={props.number}>
      <h2>
        <Accordion.Trigger className="flex w-full items-center gap-3 px-4 py-4 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:gap-4 sm:px-6 sm:py-5">
          <span
            aria-hidden
            className={cn(
              'grid size-8 shrink-0 place-items-center rounded-full text-sm font-semibold tabular-nums',
              tone === 'done'
                ? 'bg-success/10 text-green-700 dark:text-success'
                : 'bg-muted text-muted-foreground group-data-open/step:bg-primary group-data-open/step:text-primary-foreground'
            )}
          >
            {tone === 'done' ? (
              <CheckIcon className="size-4" strokeWidth={3} />
            ) : (
              props.number
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="font-semibold tracking-tight">
              <span className="sr-only">Step {props.number}: </span>
              {props.title}
            </span>
            <span
              className={cn(
                'inline-flex items-center gap-1.5 text-xs font-medium tabular-nums',
                tone === 'problem'
                  ? 'text-amber-700 dark:text-warning'
                  : tone === 'done'
                    ? 'text-green-700 dark:text-success'
                    : 'text-muted-foreground'
              )}
            >
              {tone === 'waiting' ? (
                <Spinner className="size-3 motion-reduce:animate-none" />
              ) : null}
              {label}
            </span>
          </span>
          <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground group-data-open/step:rotate-180" />
        </Accordion.Trigger>
      </h2>
      <Accordion.Panel className="px-4 pt-3 pb-5 sm:px-6 sm:pb-6 sm:pl-18 [&_button]:transition-[background-color,scale] [&_button]:duration-150 [&_button]:ease-out-strong [&_button:focus-visible]:transition-none motion-safe:[&_button:active:not(:focus-visible)]:scale-[0.98] motion-reduce:[&_[data-slot=spinner]]:animate-none">
        <p className="max-w-prose text-sm leading-relaxed text-pretty wrap-anywhere text-muted-foreground">
          {props.description}
        </p>
        {props.children ? <div className="mt-4">{props.children}</div> : null}
      </Accordion.Panel>
    </Accordion.Item>
  )
}
