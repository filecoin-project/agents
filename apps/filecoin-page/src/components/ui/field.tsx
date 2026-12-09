'use client'

import { cn } from 'cn'
import type * as React from 'react'

function Field({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'group/field flex w-full flex-col gap-3 *:w-full [&>.sr-only]:w-auto data-[invalid=true]:text-destructive',
        className
      )}
      data-orientation="vertical"
      data-slot="field"
      role="group"
      {...props}
    />
  )
}

function FieldError({
  className,
  children,
  ...props
}: React.ComponentProps<'div'>) {
  if (!children) {
    return null
  }

  return (
    <div
      className={cn('text-sm font-normal text-destructive', className)}
      data-slot="field-error"
      role="alert"
      {...props}
    >
      {children}
    </div>
  )
}

export { Field, FieldError }
