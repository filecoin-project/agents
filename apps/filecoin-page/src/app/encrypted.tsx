/**
 * Encrypted uploads: the share-link and Access-key prompts. Link validation
 * stays lightweight here; decryption (`share-archive.ts`) loads lazily only
 * when a share is actually opened, so the locked screen never downloads FEE,
 * Keysmith, or crypto code before the visitor chooses how to unlock.
 *
 * @see https://github.com/filecoin-project/agents/tree/main/packages/encryption
 * @module
 */

import {
  type ParsedShare,
  parseShareLink,
} from '@filecoin-project/encryption/share'
import { ENCRYPTED_FILE_NAME } from '@filecoin-project/encryption/utils'
import { type Cid, equalCidBytes } from '@filecoin-project/unixfs/cid'
import { Download, LockKeyhole, Wallet } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Field, FieldError } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { contentUrl, parseSiteHost } from '../shared/address.ts'
import { SHARE_PATH } from '../shared/protocol.ts'
import { AppError } from './sw-client.ts'
import { mount, Page, unlockUrl } from './ui.tsx'
import { downloadUrl } from './views/shared.tsx'

/** Monotonic counter used to reset the Access-key form between retry attempts. */
let promptAttempt = 0

/** What the reference viewer says when a reload finds the key gone. */
const KEY_REMOVED =
  'The key was removed from the address bar when this share opened, so a reload cannot read it. Open the share link again, or paste its Access key.'

/**
 * One question in the middle of the page: what is asked, why, and a form.
 *
 * @param props.title - What the page needs, as its heading.
 * @param props.description - Where to find it.
 * @param props.footer - Another way out, under the form.
 */
function Ask(props: {
  title: string
  description: string
  children?: ReactNode
  footer?: ReactNode
}) {
  return (
    <Page center>
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
            <LockKeyhole className="size-5" />
          </div>
          <CardTitle>
            <h1>{props.title}</h1>
          </CardTitle>
          <CardDescription>{props.description}</CardDescription>
        </CardHeader>
        {props.children != null && <CardContent>{props.children}</CardContent>}
        {props.footer != null && <CardFooter>{props.footer}</CardFooter>}
      </Card>
    </Page>
  )
}

/**
 * A one-field form: the field, its button, and what is wrong with the last
 * answer.
 *
 * @param props.problem - What was wrong with the last answer, or an empty string.
 * @param props.onAnswer - Called with the trimmed text. A returned string is shown as the problem.
 */
function AnswerForm(props: {
  name: string
  label: string
  placeholder: string
  action: string
  secret?: boolean
  problem: string
  onAnswer: (value: string) => string | undefined
}) {
  const [problem, setProblem] = useState(props.problem)
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const value = String(new FormData(event.currentTarget).get(props.name))
    if (value.trim() === '') return
    setProblem(props.onAnswer(value.trim()) ?? '')
  }
  return (
    <form noValidate onSubmit={submit}>
      <Field data-invalid={problem !== '' || undefined}>
        <InputGroup className="h-11 border-input bg-background pr-1">
          <InputGroupInput
            aria-invalid={problem !== '' || undefined}
            aria-label={props.label}
            autoComplete="off"
            autoFocus
            className="pl-4 font-mono placeholder:font-sans"
            name={props.name}
            placeholder={props.placeholder}
            spellCheck={false}
            type={props.secret === true ? 'password' : 'text'}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              className="h-8 px-4"
              size="sm"
              type="submit"
              variant="default"
            >
              {props.action}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        <FieldError>{problem}</FieldError>
      </Field>
    </form>
  )
}

/**
 * Fetch the envelope, decrypt its metadata, and open the file browser.
 *
 * @param share - The parsed share link.
 * @param accessKey - The Access key, for a restricted link.
 */
async function unlock(share: ParsedShare, accessKey?: string): Promise<void> {
  mount(
    <Page center>
      <div
        className="flex items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        Fetching and decrypting
      </div>
    </Page>
  )
  const [{ openShareArchive }, { openExplorer }] = await Promise.all([
    import('./share-archive.ts'),
    import('./explorer.tsx'),
  ])
  openExplorer(await openShareArchive(share, accessKey), [])
}

/** Format a decryption failure through the lazily loaded share module. */
async function describeFailure(error: unknown): Promise<string> {
  const { shareFailure } = await import('./share-archive.ts')
  return shareFailure(error)
}

/** Ask for the Access key of a restricted link. */
function askAccessKey(share: ParsedShare, note = ''): void {
  // Warm up the decryption chunk while the visitor pastes the Access key.
  void import('./share-archive.ts').catch(() => undefined)
  mount(
    <Ask
      description="The sender has it. It starts with fak1_ and travels apart from the link."
      // A new key each time, so the form starts over with the new note.
      key={++promptAttempt}
      title="This share needs its Access key"
    >
      <AnswerForm
        action="Unlock"
        label="Access key"
        name="access-key"
        onAnswer={(value) => {
          unlock(share, value).catch((error: unknown) => {
            void describeFailure(error).then((message) => {
              askAccessKey(share, message)
            })
          })
          return undefined
        }}
        placeholder="fak1_…"
        problem={note}
        secret
      />
    </Ask>
  )
}

/**
 * Open a share link.
 *
 * @param cid - This origin's root CID.
 * @param link - The share link as text. Its key is in this text and not in the address bar.
 */
export async function openShare(cid: Cid, link: string): Promise<void> {
  let share: ParsedShare
  try {
    share = parseShareLink(link)
  } catch (error) {
    mount(
      <Ask
        description={
          error instanceof Error ? error.message : 'Copy the link again.'
        }
        title="This share link is not complete"
      />
    )
    return
  }
  if (!equalCidBytes(share.rootCid, cid)) {
    // The link names other content. Its own origin opens it.
    const base = parseSiteHost(location.host)?.base ?? location.host
    location.replace(
      contentUrl(
        share.rootCid,
        base,
        location.protocol,
        `${SHARE_PATH}${link.slice(link.indexOf('#'))}`
      )
    )
    return
  }
  if (share.accessKey == null) {
    const removed =
      (history.state as { keyRemoved?: unknown } | null)?.keyRemoved === true
    askAccessKey(share, removed ? KEY_REMOVED : '')
    return
  }
  try {
    await unlock(share)
  } catch (error) {
    if (error instanceof AppError) throw error
    mount(
      <Ask
        description={await describeFailure(error)}
        title="This share did not open"
      />
    )
  }
}

/**
 * Stored content that is an encrypted envelope, opened without its share
 * link: ask for the link.
 *
 * @param cid - This origin's root CID.
 * @param envelopePath - Where the envelope is: the root, or a file in the root folder.
 */
export function showUnlock(
  cid: Cid,
  envelopePath = '/',
  options: { wallet?: boolean } = {}
): void {
  mount(
    <Ask
      description="Paste its share link to read it. Decryption happens in this browser."
      footer={
        <div className="flex flex-wrap gap-2">
          {options.wallet === true && (
            <Button
              data-open-with-wallet
              nativeButton={false}
              render={<a href={unlockUrl(cid)} />}
              variant="outline"
            >
              <Wallet data-icon="inline-start" />
              Open with your wallet
            </Button>
          )}
          <Button
            nativeButton={false}
            render={
              // No `download` attribute: such a request would go past the service worker.
              <a href={downloadUrl(envelopePath, ENCRYPTED_FILE_NAME)} />
            }
            variant="ghost"
          >
            <Download data-icon="inline-start" />
            Download encrypted file
          </Button>
        </div>
      }
      title="This content is encrypted"
    >
      <AnswerForm
        action="Open"
        label="Share link"
        name="share-link"
        onAnswer={(value) => {
          try {
            const share = parseShareLink(value)
            if (!equalCidBytes(share.rootCid, cid))
              return 'That link is for other content.'
            // The pasted link goes to the reader as text. Its key never enters the address bar.
            openShare(cid, value.replace(/\s+/g, '')).catch(
              (error: unknown) => {
                void import('./error.tsx').then(({ showError }) =>
                  showError(error)
                )
              }
            )
            return undefined
          } catch (error) {
            return error instanceof Error ? error.message : 'Not a share link'
          }
        }}
        placeholder="https://filecoin.page/#v1/…"
        problem=""
      />
    </Ask>
  )
}
