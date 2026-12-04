/**
 * The apex page: one field that takes a CID, a DNSLink name, or a share link.
 *
 * @module
 */

import {
  AppWindow,
  ArrowRight,
  Box,
  Film,
  FolderTree,
  Globe,
  Image,
  KeyRound,
  Link2,
  type LucideIcon,
  Package,
  ShieldCheck,
} from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldError } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { parseAddressInput } from '../shared/address.ts'
import { addressUrl, EXAMPLES } from './examples.ts'
import { mount, Page } from './ui.tsx'

/** What the field says it recognized, by kind of address. */
const KINDS = {
  content: { label: 'CID', icon: Box },
  dnslink: { label: 'Domain', icon: Globe },
  share: { label: 'Share link', icon: KeyRound },
  piece: { label: 'Piece', icon: Package },
  'legacy-piece': { label: 'PieceCID v1', icon: Package },
} as const

/** What the gateway does, each as an icon, a term, and its meaning. */
const POINTS: readonly (readonly [LucideIcon, string, string])[] = [
  [
    ShieldCheck,
    'Verified',
    'Every block is checked against its CID before any of it is shown.',
  ],
  [
    KeyRound,
    'Private',
    'Share links are decrypted in this browser. The key never leaves the page.',
  ],
  [
    AppWindow,
    'Pages, files, folders',
    'A folder with an index.html opens as a web page. Anything else opens in a viewer or a file tree.',
  ],
]

/** Stored content to try, one of each kind the gateway opens. */
const TRY: readonly (readonly [LucideIcon, string, string])[] = [
  [FolderTree, 'A folder', EXAMPLES.folder],
  [Globe, 'A website', EXAMPLES.website],
  [Image, 'An image', EXAMPLES.image],
  [Film, 'A video', EXAMPLES.video],
]

/** The home page. */
function Home() {
  const [value, setValue] = useState('')
  const [problem, setProblem] = useState('')
  const parsed =
    value.trim() === '' ? undefined : parseAddressInput(value, location.host)
  const kind = parsed == null ? undefined : KINDS[parsed.kind]

  const open = (event: FormEvent): void => {
    event.preventDefault()
    if (parsed == null) {
      setProblem('That is not a CID, a PieceCID, a domain, or a share link.')
      return
    }
    try {
      location.assign(addressUrl(value) as string)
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
              <InputGroupAddon align="inline-start" className="pl-5">
                <Link2 />
              </InputGroupAddon>
              <InputGroupInput
                aria-invalid={problem !== '' || undefined}
                aria-label="Address"
                autoCapitalize="off"
                autoComplete="off"
                autoFocus
                className="h-full pl-3 font-mono text-[15px] placeholder:font-sans"
                name="address"
                onChange={(event) => {
                  setValue(event.target.value)
                  setProblem('')
                }}
                placeholder="CID, PieceCID, domain, or share link"
                spellCheck={false}
                value={value}
              />
              <InputGroupAddon align="inline-end">
                {kind != null && (
                  <Badge className="max-sm:hidden" variant="secondary">
                    <kind.icon data-icon="inline-start" />
                    {kind.label}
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
        <ul className="mt-4 flex flex-wrap items-center gap-2 text-sm">
          <li className="mr-1 text-muted-foreground">Try</li>
          {TRY.map(([Icon, label, address]) => (
            <li key={label}>
              <Button
                nativeButton={false}
                render={<a href={addressUrl(address)} />}
                size="sm"
                variant="outline"
              >
                <Icon data-icon="inline-start" />
                {label}
              </Button>
            </li>
          ))}
        </ul>
        <dl className="mt-16 grid gap-x-8 gap-y-8 border-t pt-8 text-sm/6 sm:grid-cols-3">
          {POINTS.map(([Icon, term, meaning]) => (
            <div className="flex flex-col gap-1.5" key={term}>
              <dt className="flex flex-col gap-3 font-medium">
                <span className="grid size-9 place-items-center rounded-xl bg-accent text-primary">
                  <Icon aria-hidden className="size-[18px]" />
                </span>
                {term}
              </dt>
              <dd className="text-pretty text-muted-foreground">{meaning}</dd>
            </div>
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
