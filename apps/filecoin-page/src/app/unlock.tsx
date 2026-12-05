/**
 * The apex page where an owner opens an encrypted upload with a wallet:
 * `filecoin.page/unlock/{cid}`. It finds the upload, lists the browser's
 * wallets, asks the chosen one to sign, and sends the tab to the root's own
 * origin with a share link. The work is in `owner.ts`.
 *
 * @module
 */

import { ArrowLeft, LockKeyholeOpen, Wallet as WalletIcon } from 'lucide-react'
import type { CID } from 'multiformats/cid'
import { type ReactNode, useEffect, useState } from 'react'
import type { Address } from 'viem'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { Gateway } from '../ipfs/gateway.ts'
import { Network } from '../ipfs/network.ts'
import { contentUrl } from '../shared/address.ts'
import {
  ALLOW_HTTP,
  FALLBACK_GATEWAYS,
  FILECOIN_API,
  ROUTERS,
} from '../shared/config.ts'
import { SHARE_PATH } from '../shared/protocol.ts'
import {
  findCommitment,
  findUpload,
  type OwnedUpload,
  shareWithOwner,
  toUnlockError,
} from './owner.ts'
import { mount, Page } from './ui.tsx'
import {
  connectWallet,
  rememberSignatures,
  type Wallet,
  walletSigner,
  watchWallets,
} from './wallet.ts'

/** What the page is doing. */
type Step =
  | { kind: 'reading' }
  | { kind: 'choose'; upload: OwnedUpload; problem: string }
  | { kind: 'signing'; wallet: Wallet }
  | { kind: 'opening' }
  | { kind: 'failed'; message: string }

/** `0x1234…cdef`, for an address in running text. */
const short = (address: string): string =>
  `${address.slice(0, 6)}…${address.slice(-4)}`

/** The account to sign with: the owner when the wallet shares it, else the first one. */
function pickAccount(
  accounts: readonly Address[],
  owner: string | undefined
): Address | undefined {
  if (owner == null) return accounts[0]
  return accounts.find(
    (account) => account.toLowerCase() === owner.toLowerCase()
  )
}

/** The owner's commitment lookups, by address, so each runs once and starts before the wallet is picked. */
const lookups = new Map<string, Promise<string | undefined>>()

/**
 * The commitment the owner's data sets record for the upload's group key,
 * looked up once per address. A failed lookup is undefined, and the wallet
 * then signs twice.
 */
function commitmentFor(
  upload: OwnedUpload,
  owner: string
): Promise<string | undefined> {
  const key = owner.toLowerCase()
  let lookup = lookups.get(key)
  if (lookup == null) {
    lookup = findCommitment(
      FILECOIN_API,
      owner,
      upload.header.view.groupKeyId
    ).catch(() => undefined)
    lookups.set(key, lookup)
  }
  return lookup
}

/**
 * Sign with a wallet and leave for the share link.
 *
 * @returns A problem to show, or undefined once the tab is leaving.
 */
async function unlockWith(
  cid: CID,
  upload: OwnedUpload,
  wallet: Wallet
): Promise<string | undefined> {
  const owner = upload.header.view.owner
  try {
    const accounts = await connectWallet(wallet)
    const account = pickAccount(accounts, owner)
    if (account == null)
      return owner == null
        ? 'The wallet shared no account'
        : `This upload belongs to ${owner}. Switch to that account in ${wallet.info.name} and try again.`
    const commitment = await commitmentFor(upload, account)
    const signer = rememberSignatures(walletSigner(wallet, account))
    try {
      const viewer = contentUrl(
        cid,
        location.host,
        location.protocol,
        SHARE_PATH
      )
      const link = await shareWithOwner(upload, signer, viewer, commitment)
      // The key is in the fragment, which the root's origin takes out of the address bar at once.
      location.replace(link)
      return undefined
    } finally {
      signer.forget()
    }
  } catch (error) {
    return toUnlockError(error).message
  }
}

/** One wallet as a button: its icon and its name. */
function WalletButton(props: {
  wallet: Wallet
  onPick: (wallet: Wallet) => void
}) {
  const { info } = props.wallet
  return (
    <Button
      className="h-11 w-full justify-start gap-3 px-3"
      data-wallet={info.rdns || info.uuid}
      onClick={() => props.onPick(props.wallet)}
      variant="outline"
    >
      {info.icon === '' ? (
        <WalletIcon aria-hidden className="size-5" />
      ) : (
        <img alt="" className="size-5 rounded" src={info.icon} />
      )}
      {info.name}
    </Button>
  )
}

/** The unlock page for one root CID. */
function Unlock(props: { cid: CID }) {
  const { cid } = props
  const [step, setStep] = useState<Step>({ kind: 'reading' })
  // Undefined until the first search ends. A wallet that answers later still joins the list.
  const [wallets, setWallets] = useState<Wallet[]>()
  useEffect(() => watchWallets(setWallets), [])
  const back = contentUrl(cid, location.host, location.protocol)

  useEffect(() => {
    const controller = new AbortController()
    const gateway = new Gateway(
      new Network({
        routers: ROUTERS,
        allowHttp: ALLOW_HTTP,
        fallbacks: FALLBACK_GATEWAYS,
      })
    )
    findUpload(gateway, cid, controller.signal).then(
      (upload) => {
        // The lookup runs while the visitor picks a wallet.
        const { owner } = upload.header.view
        if (owner != null) void commitmentFor(upload, owner)
        setStep({ kind: 'choose', upload, problem: '' })
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setStep({ kind: 'failed', message: toUnlockError(error).message })
      }
    )
    return () => controller.abort()
  }, [cid])

  const pick = (upload: OwnedUpload, wallet: Wallet) => {
    setStep({ kind: 'signing', wallet })
    void unlockWith(cid, upload, wallet).then((problem) => {
      setStep(
        problem == null
          ? { kind: 'opening' }
          : { kind: 'choose', upload, problem }
      )
    })
  }

  let body: ReactNode
  let description: string
  if (step.kind === 'reading') {
    description =
      'Reading the encrypted upload and checking it against its CID.'
    body = (
      <div
        className="flex items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        Fetching the upload
      </div>
    )
  } else if (step.kind === 'choose') {
    const owner = step.upload.header.view.owner
    description =
      owner == null
        ? 'Connect the wallet that uploaded it.'
        : `It belongs to ${short(owner)}. Connect that wallet.`
    body = (
      <div className="flex flex-col gap-3">
        {wallets == null ? (
          <div
            className="flex items-center gap-3 text-sm text-muted-foreground"
            role="status"
          >
            <Spinner />
            Looking for wallets
          </div>
        ) : wallets.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-no-wallet>
            This browser has no wallet extension. Install one, or open this page
            in your wallet's own browser.
          </p>
        ) : (
          wallets.map((wallet) => (
            <WalletButton
              key={wallet.info.uuid}
              onPick={(picked) => pick(step.upload, picked)}
              wallet={wallet}
            />
          ))
        )}
        {step.problem !== '' && (
          <p className="text-sm text-destructive" data-slot="field-error">
            {step.problem}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          Your wallet asks you to sign once, or twice when this page can't find
          your data sets to check the key against. That signature is the key to
          every upload under this group key, so sign it only here, on{' '}
          {location.host}, and never on a page whose address holds a CID. The
          signature and the key stay in this browser. To find your data sets,
          the page sends your wallet address to the Filecoin API.
        </p>
      </div>
    )
  } else if (step.kind === 'signing') {
    description = `Connect, then confirm the signature in ${step.wallet.info.name}.`
    body = (
      <div
        className="flex items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        Waiting for {step.wallet.info.name}
      </div>
    )
  } else if (step.kind === 'opening') {
    description = 'The key works. Opening the upload.'
    body = (
      <div
        className="flex items-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        <Spinner />
        Opening
      </div>
    )
  } else {
    description = 'The upload could not be opened with a wallet.'
    body = (
      <p className="text-sm text-destructive" data-slot="field-error">
        {step.message}
      </p>
    )
  }

  return (
    <Page center>
      <Card className="w-full max-w-md" data-unlock={step.kind}>
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
            <LockKeyholeOpen className="size-5" />
          </div>
          <CardTitle>
            <h1>Open with your wallet</h1>
          </CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>{body}</CardContent>
        <CardFooter>
          <Button
            nativeButton={false}
            render={<a href={back} />}
            variant="ghost"
          >
            <ArrowLeft data-icon="inline-start" />
            Use a share link instead
          </Button>
        </CardFooter>
      </Card>
    </Page>
  )
}

/**
 * Show the unlock page.
 *
 * @param cid - The upload's root CID.
 */
export function showUnlockWithWallet(cid: CID): void {
  document.title = 'Open with your wallet · filecoin.page'
  mount(<Unlock cid={cid} />)
}
