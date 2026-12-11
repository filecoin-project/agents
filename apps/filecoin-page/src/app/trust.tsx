/**
 * The verification/encryption badge in the file browser header and its
 * dropdown menu of CIDs, providers, and help links.
 *
 * @module
 */

import { parseCid } from '@filecoin-project/unixfs/cid'
import {
  Check,
  ChevronDown,
  CircleQuestionMark,
  Copy,
  ExternalLink,
  LockKeyhole,
  ShieldCheck,
} from 'lucide-react'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { formatBytes, shorten } from '@/lib/format'
import { contentUrl, parseSiteHost } from '../shared/address.ts'
import type { Stat } from '../shared/protocol.ts'
import type { Source } from './source.ts'
import { listProviders } from './sw-client.ts'
import { helpUrl } from './ui.tsx'

/** One line of the details menu that copies its value: a CID or a name. */
function CopyRow(props: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <DropdownMenuItem
      // The menu stays open, so the row can say that the value was copied.
      closeOnClick={false}
      data-copy={props.label}
      onClick={() => {
        void navigator.clipboard
          .writeText(props.value)
          .then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => undefined)
      }}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-normal text-muted-foreground text-xs">
          {props.label}
        </span>
        <span className="truncate font-mono text-xs">
          {props.value.length > 40 ? shorten(props.value, 14) : props.value}
        </span>
      </span>
      {copied ? (
        <Check aria-label="Copied" className="text-success" />
      ) : (
        <Copy aria-label="Copy" className="text-muted-foreground" />
      )}
    </DropdownMenuItem>
  )
}

/**
 * Why the content can be trusted, as a badge that opens the details: how
 * it was checked, the CIDs with a copy action, where it came from, and a
 * link to the help page.
 *
 * @param props.source - The content.
 * @param props.current - The file or folder that is open, when it is not the root.
 */
export function Trust(props: { source: Source; current: Stat | undefined }) {
  const { source, current } = props
  const { encrypted, piece } = source
  const Icon = encrypted ? LockKeyhole : ShieldCheck
  const [providers, setProviders] = useState<string[]>()
  const [rootListed, setRootListed] = useState(false)
  const base = parseSiteHost(location.host)?.base
  // The link follows the open path, which changes while the menu's answer stays.
  const rootUrl =
    rootListed && base != null
      ? contentUrl(
          parseCid(source.cid),
          base,
          location.protocol,
          location.pathname
        )
      : undefined
  const named = !encrypted && piece == null && source.title !== source.cid
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // The worker reorders its providers as they answer, so each opening asks again.
        if (!open) return
        if (piece != null) setProviders([new URL(piece.provider).host])
        void listProviders(piece != null && !encrypted).then((listed) => {
          if (piece == null)
            setProviders(
              listed.providers.map(
                ({ origin, fallback }) =>
                  `${new URL(origin).host}${fallback === true ? ' (public gateway)' : ''}`
              )
            )
          // A CAR that the routers list also opens under its root, block by block. A share
          // stays where it is unlocked: the root's origin would ask for the link again.
          setRootListed(!encrypted && listed.rootListed === true)
        })
      }}
    >
      <DropdownMenuTrigger
        render={
          <Badge
            className="shrink-0 cursor-pointer"
            data-trust={encrypted ? 'encrypted' : 'verified'}
            render={<button type="button" />}
            variant="outline"
          />
        }
      >
        <Icon className="text-success" data-icon="inline-start" />
        {/* The narrowest phones keep the icon and the name for a screen reader. */}
        <span className="max-[359px]:sr-only">
          {encrypted ? 'Encrypted' : 'Verified'}
        </span>
        <ChevronDown data-icon="inline-end" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 max-w-[90vw]">
        <p className="px-3 py-2 text-muted-foreground text-xs" data-trust-how>
          {encrypted
            ? 'Decrypted in this browser. The key never leaves this page.'
            : piece == null
              ? 'Every block was checked against its CID in this browser.'
              : // A piece that is one file has its size in the toolbar. A CAR's size is shown nowhere else.
                `The whole piece${piece.cid === source.cid ? '' : `, a CAR of ${formatBytes(piece.size)},`} was checked against its PieceCID in this browser.`}
        </p>
        <DropdownMenuSeparator />
        {named && <CopyRow label="DNSLink name" value={source.title} />}
        {piece != null && <CopyRow label="PieceCID" value={piece.cid} />}
        {piece?.cid !== source.cid && (
          <CopyRow
            label={encrypted ? 'Encrypted root CID' : 'Root CID'}
            value={source.cid}
          />
        )}
        {!encrypted && current != null && current.cid !== source.cid && (
          <CopyRow
            label={current.kind === 'directory' ? 'This folder' : 'This file'}
            value={current.cid}
          />
        )}
        {rootUrl != null && (
          <DropdownMenuItem data-trust-root render={<a href={rootUrl} />}>
            <ExternalLink />
            Open under the root CID
          </DropdownMenuItem>
        )}
        {providers != null && providers.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <div className="px-3 py-2 text-xs" data-trust-providers>
              <span className="text-muted-foreground">
                {providers.length === 1
                  ? 'Storage provider'
                  : 'Storage providers'}
              </span>
              <ul className="mt-1 flex flex-col gap-0.5 font-mono">
                {providers.slice(0, 6).map((host) => (
                  <li className="truncate" key={host}>
                    {host}
                  </li>
                ))}
                {providers.length > 6 && (
                  <li className="font-sans text-muted-foreground">
                    and {providers.length - 6} more
                  </li>
                )}
              </ul>
            </div>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-trust-help
          render={
            <a
              href={helpUrl(
                encrypted ? 'shares' : piece == null ? 'verification' : 'pieces'
              )}
            />
          }
        >
          <CircleQuestionMark />
          {encrypted ? 'How shares work' : 'How this is checked'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
