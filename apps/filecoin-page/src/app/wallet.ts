/**
 * Browser wallets, for an owner who opens an encrypted upload with the
 * wallet that uploaded it. Wallets are found with EIP-6963, which every
 * current extension wallet answers, and asked with EIP-1193 requests. Nothing
 * here talks to a chain: the signature Keysmith asks for names no chain, so the
 * wallet's network doesn't matter.
 *
 * @see https://eips.ethereum.org/EIPS/eip-6963
 * @module
 */

import type { OwnerSigner } from '@filecoin-project/encryption/group-key'
import {
  type Address,
  type EIP1193Provider,
  getAddress,
  getTypesForEIP712Domain,
  serializeTypedData,
} from 'viem'

/** What a wallet says about itself when it answers. */
export interface WalletInfo {
  /** Unique for this page load. */
  uuid: string
  /** The wallet's name, such as `MetaMask`. */
  name: string
  /** A `data:` URL of its icon. */
  icon: string
  /** Its reverse DNS name, such as `io.metamask`. */
  rdns: string
}

/** A wallet the page found. */
export interface Wallet {
  info: WalletInfo
  provider: EIP1193Provider
}

/** Milliseconds before the page falls back to `window.ethereum` and says whether it found a wallet. */
const DISCOVERY_MS = 400

/** The event a wallet answers with. */
interface AnnounceEvent extends Event {
  detail?: { info?: Partial<WalletInfo>; provider?: EIP1193Provider }
}

/** A `data:` image URL, or nothing: an icon is shown in an `<img>`, and only data URLs are allowed there. */
const safeIcon = (icon: unknown): string =>
  typeof icon === 'string' &&
  /^data:image\/(png|svg\+xml|webp|jpeg);/i.test(icon)
    ? icon
    : ''

/** The key of the `window.ethereum` fallback, which an announced wallet replaces. */
const LEGACY = 'injected'

/**
 * Watch for the browser's wallets. Each extension answers with its name,
 * its icon, and its provider, and one may answer late, so the watch keeps
 * listening until it is stopped. When none has answered after
 * {@link DISCOVERY_MS}, the older `window.ethereum` counts as one, if it is
 * there, and `onChange` is called even with an empty list, so the page can
 * say that it found none.
 *
 * @param onChange - Called with every wallet found so far, each time the list changes.
 * @returns A function that stops the watch.
 */
export function watchWallets(
  onChange: (wallets: Wallet[]) => void
): () => void {
  const found = new Map<string, Wallet>()
  const listener = (event: Event): void => {
    const { info, provider } = (event as AnnounceEvent).detail ?? {}
    if (
      info == null ||
      provider == null ||
      typeof provider.request !== 'function' ||
      typeof info.uuid !== 'string' ||
      typeof info.name !== 'string'
    )
      return
    // The fallback goes only when its own extension announces itself: another wallet's
    // announcement must not hide the one that may hold the owner's account.
    if (found.get(LEGACY)?.provider === provider) found.delete(LEGACY)
    found.set(info.uuid, {
      info: {
        uuid: info.uuid,
        name: info.name.slice(0, 64),
        icon: safeIcon(info.icon),
        rdns: typeof info.rdns === 'string' ? info.rdns : '',
      },
      provider,
    })
    onChange([...found.values()])
  }
  window.addEventListener('eip6963:announceProvider', listener)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  const timer = setTimeout(() => {
    if (found.size === 0) {
      const legacy = (window as { ethereum?: EIP1193Provider }).ethereum
      if (legacy != null && typeof legacy.request === 'function')
        found.set(LEGACY, {
          info: { uuid: LEGACY, name: 'Browser wallet', icon: '', rdns: '' },
          provider: legacy,
        })
    }
    onChange([...found.values()])
  }, DISCOVERY_MS)
  return () => {
    clearTimeout(timer)
    window.removeEventListener('eip6963:announceProvider', listener)
  }
}

/**
 * Ask a wallet for its accounts. The wallet shows its own prompt the first
 * time.
 *
 * @param wallet - The wallet.
 * @returns The accounts the wallet shares, checksummed.
 */
export async function connectWallet(wallet: Wallet): Promise<Address[]> {
  const accounts = await wallet.provider.request({
    method: 'eth_requestAccounts',
  })
  return accounts.map((address) => getAddress(address))
}

/**
 * The account as the signer Keysmith asks to sign `GroupKey`.
 *
 * @param wallet - The wallet that holds the account.
 * @param address - The account.
 */
export function walletSigner(wallet: Wallet, address: Address): OwnerSigner {
  return {
    address,
    signTypedData: async (args) => {
      const types = {
        EIP712Domain: getTypesForEIP712Domain({ domain: args.domain }),
        ...args.types,
      }
      const typedData = serializeTypedData({
        domain: args.domain,
        message: args.message,
        primaryType: args.primaryType,
        types,
      } as Parameters<typeof serializeTypedData>[0])
      return (await wallet.provider.request({
        method: 'eth_signTypedData_v4',
        params: [address, typedData],
      })) as `0x${string}`
    },
  }
}

/** A signer that keeps the signatures its wallet gave. */
export interface RememberingSigner extends OwnerSigner {
  /**
   * How many real signatures of one message the wallet gives before the
   * first is reused: 2 while Keysmith compares two signatures, 1 once it
   * checks the key against a recorded commitment instead.
   */
  asks: 1 | 2
  /** Drop the signatures it keeps. */
  forget(): void
}

/**
 * A signer that asks the wallet for each message {@link RememberingSigner.asks}
 * times at most, and then answers with the first signature. Keysmith derives
 * the group key on every call, and opening an upload and making its share
 * link are two calls. Without a commitment Keysmith signs twice on each, so
 * the wallet would ask four times. Both real signatures still reach
 * Keysmith's comparison, so its check still runs.
 *
 * @param signer - The wallet's signer.
 */
export function rememberSignatures(signer: OwnerSigner): RememberingSigner {
  const seen = new Map<string, `0x${string}`[]>()
  const remembering: RememberingSigner = {
    address: signer.address,
    asks: 2,
    async signTypedData(args) {
      const key = JSON.stringify(args, (_, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value
      )
      const known = seen.get(key) ?? []
      if (known.length >= remembering.asks) return known[0] as `0x${string}`
      const signature = await signer.signTypedData(args)
      seen.set(key, [...known, signature])
      return signature
    },
    forget() {
      seen.clear()
    },
  }
  return remembering
}
