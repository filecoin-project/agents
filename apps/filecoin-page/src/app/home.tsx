/**
 * The apex page: one field that takes a CID, a DNSLink name, or a share link.
 *
 * @module
 */

import { ArrowRight } from 'lucide-react'
import { type FormEvent, Fragment, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Field, FieldError } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Separator } from '@/components/ui/separator'
import { contentUrl, dnslinkUrl, parseAddressInput } from '../shared/address.ts'
import { mount, Page } from './ui.tsx'

/** What the field says it recognized, by kind of address. */
const KINDS = {
  content: 'CID',
  dnslink: 'Domain',
  share: 'Share link',
} as const

/** What the gateway does, each as a term and its meaning. */
const POINTS = [
  [
    'Verified',
    'Every block is checked against its CID before any of it is shown.',
  ],
  [
    'Private',
    'Share links are decrypted in this browser. The key never leaves the page.',
  ],
  [
    'Pages, files, folders',
    'A folder with an index.html opens as a web page. Anything else opens in a viewer or a file tree.',
  ],
] as const

/** The home page. */
function Home() {
  const [value, setValue] = useState('')
  const [problem, setProblem] = useState('')
  const parsed = value.trim() === '' ? undefined : parseAddressInput(value)

  const open = (event: FormEvent): void => {
    event.preventDefault()
    if (parsed == null) {
      setProblem('That is not a CID, a domain, or a share link.')
      return
    }
    try {
      const { host, protocol } = location
      if (parsed.kind === 'dnslink')
        location.assign(dnslinkUrl(parsed.domain, host, protocol, parsed.rest))
      else if (parsed.kind === 'share')
        location.assign(
          contentUrl(parsed.cid, host, protocol, `/#${parsed.fragment}`)
        )
      else location.assign(contentUrl(parsed.cid, host, protocol, parsed.rest))
    } catch (error) {
      setProblem(
        error instanceof Error
          ? error.message
          : 'That address cannot be opened.'
      )
    }
  }

  return (
    <Page>
      <div className="mx-auto flex w-full max-w-2xl flex-col pt-[10vh] pb-16 2xl:max-w-3xl 2xl:pt-[14vh]">
        <h1 className="text-4xl leading-[1.05] font-semibold tracking-[-0.035em] text-balance sm:text-6xl 2xl:text-7xl">
          Open anything stored on Filecoin.
        </h1>
        <p className="mt-5 max-w-[56ch] text-base/7 text-pretty text-muted-foreground sm:text-lg/8">
          Your browser fetches it from storage providers, verifies it, and
          decrypts it. No server in between reads it.
        </p>
        <form className="mt-10" noValidate onSubmit={open}>
          <Field data-invalid={problem !== '' || undefined}>
            <InputGroup className="h-14 border-input bg-background pr-1 shadow-xs">
              <InputGroupInput
                aria-invalid={problem !== '' || undefined}
                aria-label="Address"
                autoCapitalize="off"
                autoComplete="off"
                autoFocus
                className="h-full pl-5 font-mono text-[15px] placeholder:font-sans"
                name="address"
                onChange={(event) => {
                  setValue(event.target.value)
                  setProblem('')
                }}
                placeholder="CID, domain, or share link"
                spellCheck={false}
                value={value}
              />
              <InputGroupAddon align="inline-end">
                {parsed != null && (
                  <Badge className="max-sm:hidden" variant="secondary">
                    {KINDS[parsed.kind]}
                  </Badge>
                )}
                <InputGroupButton
                  className="h-11 px-5"
                  size="sm"
                  type="submit"
                  variant="default"
                >
                  Open
                  <ArrowRight data-icon="inline-end" />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            <FieldError className="pl-5">{problem}</FieldError>
          </Field>
        </form>
        <dl className="mt-16 grid gap-x-8 gap-y-4 text-sm/6 sm:grid-cols-[11rem_1fr]">
          {POINTS.map(([term, meaning], index) => (
            <Fragment key={term}>
              {index > 0 && <Separator className="sm:col-span-2" />}
              <dt className="font-medium">{term}</dt>
              <dd className="text-pretty text-muted-foreground">{meaning}</dd>
            </Fragment>
          ))}
        </dl>
      </div>
    </Page>
  )
}

/** Show the home page. */
export function showHome(): void {
  mount(<Home />)
}
