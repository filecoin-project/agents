/**
 * The help page, on the apex at `/help`: what the gateway opens, every
 * address it reads, and what each screen does.
 *
 * @module
 */

import {
  AppWindow,
  ArrowUpRight,
  ChevronDown,
  CircleAlert,
  Download,
  Eye,
  Globe,
  KeyRound,
  Link2,
  type LucideIcon,
  Package,
  Route,
  Ruler,
  ShieldCheck,
  SunMoon,
  TableOfContents,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { FALLBACK_GATEWAYS, FILECOIN_API, ROUTERS } from '../shared/config.ts'
import { addressUrl, EXAMPLES } from './examples.ts'
import { homeUrl, mount, Page } from './ui.tsx'

/** The sections, in order: the id of the heading, its title, and its icon. */
const SECTIONS: readonly (readonly [id: string, title: string, LucideIcon])[] =
  [
    ['addresses', 'Addresses', Link2],
    ['verification', 'Verification', ShieldCheck],
    ['websites', 'Websites and folders', AppWindow],
    ['redirects', 'Redirects and single-page apps', Route],
    ['viewers', 'Viewers', Eye],
    ['downloads', 'Downloads', Download],
    ['shares', 'Encrypted shares', KeyRound],
    ['dnslink', 'Domains with DNSLink', Globe],
    ['pieces', 'Pieces', Package],
    ['appearance', 'Appearance', SunMoon],
    ['errors', 'Errors', CircleAlert],
    ['limits', 'Limits', Ruler],
  ]

/** The host of a URL from the build's settings, as the page names it. */
const hostOf = (url: string): string => new URL(url).host

/** Names joined as a sentence lists them: `a`, `a and b`, or `a, b, and c`. */
function listed(names: readonly string[]): string {
  if (names.length < 3) return names.join(' and ')
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`
}

/** An address, a path, or a name, set in the monospace face. */
function C(props: { children: ReactNode }) {
  return (
    <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.8125rem] break-words max-sm:break-all">
      {props.children}
    </code>
  )
}

/** A link in running text. */
function A(props: { href: string | undefined; children: ReactNode }) {
  return (
    <a
      className="font-medium text-primary underline decoration-primary/40 underline-offset-4 transition-colors outline-none hover:decoration-primary focus-visible:ring-3 focus-visible:ring-ring/30"
      href={props.href}
    >
      {props.children}
    </a>
  )
}

/** A link that opens one of the stored examples. */
function Try(props: { address: string; children: ReactNode }) {
  return (
    <a
      className="inline-flex items-center gap-1 font-medium text-primary underline decoration-primary/40 underline-offset-4 transition-colors outline-none hover:decoration-primary focus-visible:ring-3 focus-visible:ring-ring/30"
      data-try
      href={addressUrl(props.address)}
    >
      {props.children}
      <ArrowUpRight aria-hidden className="size-3.5" />
    </a>
  )
}

/** One section: a heading that a link can point at, then its content. */
function Section(props: { id: string; children: ReactNode }) {
  const [, title, Icon] = SECTIONS.find(([id]) => id === props.id) ?? []
  return (
    <section
      aria-labelledby={props.id}
      className="flex flex-col gap-4 border-t pt-10"
    >
      <h2
        className="flex scroll-mt-6 items-center max-lg:scroll-mt-20 gap-3 text-xl font-semibold tracking-tight"
        id={props.id}
      >
        {Icon != null && (
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent text-primary">
            <Icon aria-hidden className="size-4" />
          </span>
        )}
        {title}
      </h2>
      {props.children}
    </section>
  )
}

/** A paragraph of a section. */
function P(props: { children: ReactNode }) {
  return <p className="text-pretty text-muted-foreground">{props.children}</p>
}

/** A list of a section. Each child is one `<li>`. */
function List(props: { children: ReactNode }) {
  return (
    <ul className="flex list-disc flex-col gap-2 pl-5 text-pretty text-muted-foreground marker:text-border">
      {props.children}
    </ul>
  )
}

/** A term that a list item or a paragraph starts with. */
function B(props: { children: ReactNode }) {
  return (
    <strong className="font-medium text-foreground">{props.children}</strong>
  )
}

/**
 * A table of two columns. The first holds an address or a name and does not
 * wrap on a wide window. On a phone the two cells of a row stack, and the
 * column titles are left out.
 *
 * @param props.head - The column titles.
 * @param props.rows - The two cells of each row.
 */
function Rows(props: {
  head: readonly [string, string]
  rows: readonly { name: ReactNode; text: ReactNode }[]
}) {
  return (
    <div className="overflow-hidden rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/40 hover:bg-muted/40 max-sm:hidden">
            {props.head.map((title) => (
              <TableHead className="h-9 px-4 text-xs" key={title}>
                {title}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {props.rows.map(({ name, text }, row) => (
            <TableRow
              className="hover:bg-transparent max-sm:flex max-sm:flex-col"
              // biome-ignore lint/suspicious/noArrayIndexKey: the rows are constants
              key={row}
            >
              <TableCell className="px-4 py-3 align-top whitespace-normal text-foreground max-sm:pb-0 sm:whitespace-nowrap">
                {name}
              </TableCell>
              <TableCell className="px-4 py-3 align-top max-sm:pt-1.5 sm:min-w-48 whitespace-normal text-pretty text-muted-foreground">
                {text}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

/** The id of the section nearest the top of the window, for the list of contents. */
function useCurrentSection(): string | undefined {
  const [current, setCurrent] = useState<string>()
  useEffect(() => {
    const headings = SECTIONS.map(([id]) => document.getElementById(id)).filter(
      (heading) => heading != null
    )
    const update = (): void => {
      // The last heading above a line a third of the way down the window.
      const line = window.innerHeight / 3
      let found: string | undefined
      for (const heading of headings)
        if (heading.getBoundingClientRect().top <= line) found = heading.id
      setCurrent(found)
    }
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  return current
}

/**
 * The list of contents. On a wide window it is a list beside the text. On a
 * narrow one it is a menu that stays at the top of the window, and its
 * button names the section being read.
 */
function Contents() {
  const current = useCurrentSection()
  const title = SECTIONS.find(([id]) => id === current)?.[1]
  return (
    <nav
      aria-label="On this page"
      className="z-10 max-lg:sticky max-lg:top-0 max-lg:-mx-5 max-lg:border-b max-lg:bg-background/90 max-lg:px-5 max-lg:py-2.5 max-lg:backdrop-blur-sm sm:max-lg:-mx-8 sm:max-lg:px-8 lg:sticky lg:top-8 lg:max-h-[calc(100vh-4rem)] lg:w-52 lg:shrink-0 lg:self-start lg:overflow-y-auto"
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              className="w-full justify-between lg:hidden"
              data-contents-menu
              variant="outline"
            />
          }
        >
          <span className="flex min-w-0 items-center gap-2">
            <TableOfContents data-icon="inline-start" />
            <span className="truncate">{title ?? 'On this page'}</span>
          </span>
          <ChevronDown data-icon="inline-end" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-(--anchor-width) lg:hidden"
        >
          {SECTIONS.map(([id, name, Icon]) => (
            <DropdownMenuItem
              aria-current={current === id ? 'location' : undefined}
              className="aria-[current=location]:font-medium aria-[current=location]:text-primary"
              key={id}
              render={<a href={`#${id}`} />}
            >
              <Icon />
              {name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <p className="mb-2 px-2.5 text-xs font-medium text-muted-foreground max-lg:hidden">
        On this page
      </p>
      <ul className="flex flex-col gap-px text-sm max-lg:hidden">
        {SECTIONS.map(([id, name]) => (
          <li key={id}>
            <a
              aria-current={current === id ? 'location' : undefined}
              className="block rounded-lg px-2.5 py-1.5 text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 aria-[current=location]:bg-accent aria-[current=location]:text-accent-foreground"
              href={`#${id}`}
            >
              {name}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** The help page. */
function Help() {
  const routers = listed(ROUTERS.map(hostOf))
  const fallbacks = listed(FALLBACK_GATEWAYS.map(hostOf))
  const api = hostOf(FILECOIN_API)
  // A direct visit to `/help#pieces`: the browser looked for the heading before this page drew it.
  useEffect(() => {
    document.getElementById(location.hash.slice(1))?.scrollIntoView()
  }, [])
  return (
    <Page help>
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 pt-4 pb-24 lg:flex-row lg:gap-14 lg:pt-14">
        <Contents />
        <article className="flex min-w-0 max-w-[46rem] flex-1 flex-col gap-12 text-[15px]/7">
          <header className="flex flex-col gap-4">
            <h1 className="text-3xl leading-[1.1] font-semibold tracking-[-0.03em] text-balance sm:text-4xl">
              What filecoin.page can do
            </h1>
            <p className="text-base/7 text-pretty text-muted-foreground sm:text-lg/8">
              filecoin.page opens content stored on Filecoin and IPFS. Your
              browser fetches it from storage providers, checks it, and shows it
              as a website, a file tree, or in a viewer. It also decrypts
              encrypted shares. No server in between reads the content or a key.
            </p>
            <P>
              Paste an address into the box on the{' '}
              <A href={homeUrl()}>home page</A>, or try a stored{' '}
              <Try address={EXAMPLES.folder}>folder</Try>,{' '}
              <Try address={EXAMPLES.website}>website</Try>,{' '}
              <Try address={EXAMPLES.image}>image</Try>, or{' '}
              <Try address={EXAMPLES.video}>video</Try>.
            </P>
          </header>

          <Section id="addresses">
            <P>The address box on the home page takes any of these.</P>
            <Rows
              head={['You paste', 'It opens']}
              rows={[
                {
                  name: (
                    <>
                      A CID, such as <C>bafy…</C> or <C>Qm…</C>
                    </>
                  ),
                  text: 'The content under that root CID. A path after the CID is kept.',
                },
                {
                  name: (
                    <>
                      <C>ipfs://{'{cid}'}/path</C>
                    </>
                  ),
                  text: 'The same, from an IPFS URI.',
                },
                {
                  name: 'A link from another IPFS gateway',
                  text: (
                    <>
                      The same content here. Both forms work:{' '}
                      <C>https://gateway/ipfs/{'{cid}'}/path</C> and{' '}
                      <C>https://{'{cid}'}.ipfs.gateway/path</C>.
                    </>
                  ),
                },
                {
                  name: (
                    <>
                      A domain, such as <C>docs.ipfs.tech</C>
                    </>
                  ),
                  text: (
                    <>
                      What the domain's DNSLink record points at. Also{' '}
                      <C>ipns://docs.ipfs.tech</C> and{' '}
                      <C>/ipns/docs.ipfs.tech</C>.
                    </>
                  ),
                },
                {
                  name: (
                    <>
                      A PieceCID v2, which starts with <C>bafkzcib</C>
                    </>
                  ),
                  text: 'The piece, downloaded from a storage provider and checked whole.',
                },
                {
                  name: "A piece's link on a storage provider",
                  text: (
                    <>
                      The piece, with that provider kept as a hint. The link
                      ends with <C>/piece/{'{pieceCid}'}</C> or{' '}
                      <C>/public/{'{pieceCid}'}</C>. A Filecoin API link that
                      ends with <C>/get/{'{pieceCid}'}</C> works too.
                    </>
                  ),
                },
                {
                  name: (
                    <>
                      A share link, <C>…#v1/{'{cid}'}&d=…</C>
                    </>
                  ),
                  text: 'The encrypted upload, decrypted in this browser.',
                },
              ]}
            />
            <P>
              Each root CID, domain, and piece gets an address of its own under
              filecoin.page. The browser then keeps the storage of one site
              apart from every other site. Cookies are kept apart too, except
              one that a site sets for the whole of filecoin.page.
            </P>
            <Rows
              head={['Address', 'Serves']}
              rows={[
                {
                  name: (
                    <C>
                      https://{'{cid}'}.filecoin.page/{'{path}'}
                    </C>
                  ),
                  text: 'A path under a root CID. The CID is written as a CIDv1 in base32.',
                },
                {
                  name: (
                    <C>
                      https://filecoin.page/ipfs/{'{cid}'}/{'{path}'}
                    </C>
                  ),
                  text: "A redirect to the CID's own address.",
                },
                {
                  name: <C>https://docs-ipfs-tech.filecoin.page/</C>,
                  text: (
                    <>
                      What the DNSLink name <C>docs.ipfs.tech</C> points at.
                      Each <C>.</C> becomes <C>-</C>, and each <C>-</C> becomes{' '}
                      <C>--</C>.
                    </>
                  ),
                },
                {
                  name: (
                    <C>
                      https://filecoin.page/ipns/{'{domain}'}/{'{path}'}
                    </C>
                  ),
                  text: "A redirect to the domain's own address.",
                },
                {
                  name: <C>https://filecoin.page/piece/{'{pieceCid}'}</C>,
                  text: (
                    <>
                      A redirect to the piece's own address,{' '}
                      <C>https://p{'{digest}'}.filecoin.page/</C>.
                    </>
                  ),
                },
                {
                  name: <C>https://filecoin.page/#v1/{'{cid}'}&d=…</C>,
                  text: 'A share link. Everything after # stays in the browser.',
                },
                {
                  name: <C>https://filecoin.page/unlock/{'{cid}'}</C>,
                  text: 'Opens an encrypted upload with the wallet that uploaded it.',
                },
                {
                  name: (
                    <C>
                      https://{'{cid}'}.filecoin.page/_fp/browse/{'{path}'}
                    </C>
                  ),
                  text: 'The file browser for a path, also when the path is a web page.',
                },
              ]}
            />
            <P>These query parameters change what an address does.</P>
            <Rows
              head={['Parameter', 'Effect']}
              rows={[
                {
                  name: <C>?download=true</C>,
                  text: 'Saves the file instead of opening its viewer.',
                },
                {
                  name: <C>?filename=report.pdf</C>,
                  text: 'Saves the file under that name.',
                },
                {
                  name: <C>?network=calibration</C>,
                  text: (
                    <>
                      For a piece: looks on that Filecoin network only. The
                      value is <C>mainnet</C> or <C>calibration</C>. Without it
                      the gateway asks mainnet first, then calibration.
                    </>
                  ),
                },
                {
                  name: <C>?provider=https://…</C>,
                  text: "For a piece: a storage provider to ask. The value is the provider's URL, which is tried after every listed provider, or its number in the Filecoin API, which the API uses when its index has no copy.",
                },
              ]}
            />
            <P>
              The app keeps one path prefix for itself on every content address,{' '}
              <C>/_fp/</C>. A stored website keeps every other path.
            </P>
          </Section>

          <Section id="verification">
            <P>
              The gateway is a service worker that runs in your browser. It
              finds storage providers for a CID, fetches from them over HTTPS,
              and checks what they send.
            </P>
            <List>
              <li>
                <B>Every block is checked.</B> The worker hashes each block and
                compares the hash with the block's CID before it uses any byte.
                A block that fails is dropped, and another provider is asked.
              </li>
              <li>
                <B>Providers come from public indexes.</B> The worker asks{' '}
                {routers} which providers hold a CID and keeps the ones a
                browser can reach over HTTPS.
                {fallbacks !== '' && (
                  <>
                    {' '}
                    When none of them answers, it asks the public gateway{' '}
                    {fallbacks}, and checks those blocks in the same way.
                  </>
                )}
              </li>
              <li>
                <B>Checked content is kept.</B> Folders and files up to 8 MiB
                stay in the browser, so a second visit to a small site makes no
                network request. A stored block is hashed again when it is read.
              </li>
              <li>
                <B>Video and audio seek.</B> A player's request for a range of
                bytes becomes a request for only those bytes.
              </li>
            </List>
            <P>
              The file browser shows a <B>Verified</B> badge at the top right.
              Select it for the details: how the content was checked, the CIDs
              with a copy action, and the storage providers it came from. The
              list of CIDs holds the root CID, the open file or folder, the
              PieceCID on a piece's address, and the DNSLink name on a domain's
              address. For a share the badge reads <B>Encrypted</B>.
            </P>
          </Section>

          <Section id="websites">
            <List>
              <li>
                <B>A folder with an index.html opens as a website</B>, in the
                tab, with nothing around it. So does a single HTML file.
              </li>
              <li>
                <B>Any other folder opens as a file tree</B>, with the folder's
                README open beside it when it has one. On a phone the tree is
                behind the button at the top left.
              </li>
              <li>
                <B>The file browser opens for any path</B> under{' '}
                <C>/_fp/browse/</C>. Use it to look inside a website. An HTML
                file there has a switch between the page and its source.
              </li>
            </List>
            <P>
              A stored website runs as it would on its own domain: its pages,
              scripts, images, and links all load through the gateway and are
              checked. It can't register a service worker of its own.
            </P>
          </Section>

          <Section id="redirects">
            <P>
              A site can put a <C>_redirects</C> file at its root, as the{' '}
              <A href="https://specs.ipfs.tech/http-gateways/web-redirects-file/">
                IPFS web redirects spec
              </A>{' '}
              describes. Its rules apply only to a path that names nothing, so
              they never hide a file that exists. A single-page app needs one
              line:
            </P>
            <pre className="overflow-x-auto rounded-xl border bg-muted/40 px-4 py-3 font-mono text-[0.8125rem]/6">
              {'# Every route of the app gets index.html\n/* /index.html 200'}
            </pre>
            <P>
              Each line is <C>from to [status]</C>, and the first rule that
              matches wins. In <C>from</C>, <C>:name</C> matches one segment and
              a trailing <C>*</C> matches the rest, which <C>to</C> names as{' '}
              <C>:splat</C>:
            </P>
            <pre className="overflow-x-auto rounded-xl border bg-muted/40 px-4 py-3 font-mono text-[0.8125rem]/6">
              {
                '/blog/:year/:slug  /posts/:year/:slug/  301\n/docs/*            https://docs.example.com/:splat  302\n/private/*         /404.html  404'
              }
            </pre>
            <Rows
              head={['Status', 'What a missing path gets']}
              rows={[
                {
                  name: '200',
                  text: 'The file the rule names, at the address that was asked for.',
                },
                {
                  name: '301, 302, 303, 307, 308',
                  text: (
                    <>
                      A redirect. 301 is the default. The visitor's query goes
                      with it, and an <C>ipfs://</C> or <C>ipns://</C> target
                      opens on filecoin.page.
                    </>
                  ),
                },
                {
                  name: '404, 410, 451',
                  text: 'The page the rule names, with that status.',
                },
              ]}
            />
            <P>
              Without a matching rule, a missing path shows{' '}
              <B>Nothing at this path</B>. The gateway doesn't guess: it uses a{' '}
              <C>404.html</C> or a single-page app's <C>index.html</C> only when
              a rule names it.
            </P>
            <P>
              The rules work the same on a DNSLink name and in a CAR piece. In a
              share they stay inside the share: a rule that leads to another
              site gets a 404, because following it would tell that site who
              opened the share. A decrypted page still runs no script, so a
              single-page app shows only its HTML there.
            </P>
          </Section>

          <Section id="viewers">
            <P>
              A file opens in the viewer for its type. The type comes from the
              file's name, or from its first bytes when the name has no
              extension. The <Try address={EXAMPLES.folder}>example folder</Try>{' '}
              has one file for each viewer.
            </P>
            <Rows
              head={['File', 'Viewer']}
              rows={[
                {
                  name: 'Image',
                  text: 'Zoom with the wheel or a pinch, drag to pan, and double-click for full size. Transparency shows on a checkerboard.',
                },
                {
                  name: 'Video and audio',
                  text: "The browser's player. Seeking fetches only the part that plays.",
                },
                {
                  name: 'Code and text',
                  text: 'Syntax highlighting and line numbers, for files up to 4 MiB.',
                },
                {
                  name: 'Markdown',
                  text: 'The rendered document, with a switch to its source. Code blocks are highlighted and have a copy button. Mermaid code blocks draw as diagrams, and TeX math is typeset.',
                },
                {
                  name: 'PDF',
                  text: 'The pages, drawn as they scroll into view. The first page shows before the file has downloaded.',
                },
                {
                  name: 'HTML',
                  text: 'The page. In the file browser it has a switch to its source.',
                },
                {
                  name: 'Anything else',
                  text: 'The type, the size, and a download button.',
                },
              ]}
            />
          </Section>

          <Section id="downloads">
            <P>
              Every file has a <B>Download</B> button in the toolbar above its
              viewer. It saves the checked bytes under the file's name. A file
              with no name is saved under its CID.
            </P>
            <P>
              On a piece's address that holds several files, the button has a
              menu beside it with two choices: this file, or the whole piece as
              the CAR file it is. A folder there offers the piece.
            </P>
            <P>
              A link can ask for a download too. Add <C>?download=true</C> or{' '}
              <C>?filename=name.ext</C> to the address of a file.
            </P>
          </Section>

          <Section id="shares">
            <P>
              A share link opens an encrypted upload. The key is in the part of
              the link after <C>#</C>, which a browser never sends to a server.
              The file is fetched and checked like any other, and then decrypted
              in the page. The files open in the same file tree and viewers, and
              video in a share can seek.
            </P>
            <List>
              <li>
                <B>The key leaves the address bar at once.</B> A reload, the
                history, and a copied address don't carry it. After a reload the
                page asks for the link or the Access key again.
              </li>
              <li>
                <B>A restricted share asks for its Access key.</B> The sender
                has it. It starts with <C>fak1_</C> and travels apart from the
                link.
              </li>
              <li>
                <B>File names stay out of the address bar</B>, whatever file is
                open.
              </li>
              <li>
                <B>A decrypted web page runs no scripts</B> and loads nothing
                from other sites, and Markdown in a share loads no remote
                images. A request to another site would tell it who opened the
                share.
              </li>
              <li>
                <B>Closing the tab ends the session.</B> The key was only in
                that page's memory.
              </li>
            </List>
            <P>
              An encrypted upload opened by its CID alone shows{' '}
              <B>This content is encrypted</B> and asks for its share link. It
              also offers the encrypted file as a download.
            </P>
            <P>
              The owner can open it without a link: <B>Open with your wallet</B>{' '}
              goes to <C>filecoin.page/unlock/{'{cid}'}</C>. Connect the wallet
              that uploaded it and sign once, or twice when the page can't find
              your data sets. The page derives the key from the signature,
              checks it against the commitment your data sets record on chain
              and that it opens the upload, and opens it as a share. The key and
              the signature stay in the browser. Only the wallet address goes
              out, to the Filecoin API, to find the data sets.
            </P>
            <List>
              <li>
                <B>Sign only on filecoin.page itself.</B> That signature is the
                key to every upload under the same group key. filecoin.page
                never asks for it on an address that holds a CID, where a stored
                site could ask for it too.
              </li>
              <li>
                <B>The upload has to be stored on its own:</B> the encrypted
                file as the root, or a folder that holds only{' '}
                <C>encrypted.fee</C>. A folder with other files could run a
                script on the address where the key goes.
              </li>
              <li>
                <B>The wallet needs a private key of its own.</B> Extension
                wallets and hardware wallets work. Smart contract wallets and
                passkey wallets can't derive the key.
              </li>
              <li>
                <B>An upload inside a piece</B> opens with its share link only.
              </li>
            </List>
          </Section>

          <Section id="dnslink">
            <P>
              A domain with a <A href="https://dnslink.dev/">DNSLink</A> record
              opens by name:{' '}
              <Try address={EXAMPLES.website}>{EXAMPLES.website}</Try> is at{' '}
              <C>peerpad-net.filecoin.page</C>. The gateway reads the record
              over DNS-over-HTTPS from two resolvers at once and opens the CID
              it names.
            </P>
            <List>
              <li>
                <B>A new release shows once the last answer expires.</B> The
                answer is kept for the record's time to live, between one minute
                and one hour, and the next navigation after that asks again.
                Every file of one page load comes from the same release.
              </li>
              <li>
                <B>A visited site opens offline</B>, from the last answer, when
                no resolver can be reached.
              </li>
              <li>
                <B>The record itself isn't verified.</B> A resolver that lies
                could point the name at other content. Every block under the CID
                it names is still checked.
              </li>
              <li>
                <B>IPNS keys aren't resolved</B>, only domain names.
              </li>
            </List>
          </Section>

          <Section id="pieces">
            <P>
              A PieceCID v2 names the exact bytes of one piece on a storage
              provider. The gateway opens a piece without any IPFS index, which
              helps when a provider holds the piece and hasn't announced the
              CIDs inside it. Open one from the address box, or at{' '}
              <C>https://filecoin.page/piece/{'{pieceCid}'}</C>.
            </P>
            <List>
              <li>
                <B>Nothing shows until the whole piece matches.</B> The gateway
                downloads the piece, hashes it, and compares the result and the
                size with the PieceCID. A progress screen shows how far the
                download is. A mismatch moves on to the next provider.
              </li>
              <li>
                <B>A piece that is a CAR file opens as its content</B>: a
                website, a folder, or a file. It stays on the piece's address.
                When a provider has also indexed the CAR for IPFS and it isn't
                encrypted, the Verified menu offers{' '}
                <B>Open under the root CID</B>. There files load one at a time,
                and the whole piece isn't needed.
              </li>
              <li>
                <B>Any other piece opens as one file</B>, in the viewer its
                first bytes pick.
              </li>
              <li>
                <B>Pieces up to 2 GiB are verified.</B> A larger piece, or one
                that doesn't fit in the browser's storage, gets a link to the
                provider's own copy, marked as not verified.
              </li>
              <li>
                <B>A PieceCID v1 isn't opened.</B> A v1 starts with{' '}
                <C>baga6ea4seaq</C> and doesn't carry the size of the data, so
                the bytes can't be checked exactly. Use the v2.
              </li>
            </List>
            <P>
              The gateway looks for a provider on mainnet and then on
              calibration: first through the Filecoin API at {api}, then through
              the IPFS indexes, and last at a provider whose URL the link names.
              A provider's number goes to the Filecoin API with the first
              lookup. Add <C>?network=calibration</C> to skip the mainnet
              lookup, and <C>?provider=</C> to name a provider by its URL or by
              its number in the Filecoin API:
            </P>
            <pre className="overflow-x-auto rounded-xl border bg-muted/40 px-4 py-3 font-mono text-[0.8125rem]/6">
              {
                'https://filecoin.page/piece/{pieceCid}?network=calibration&provider=https://provider.example'
              }
            </pre>
          </Section>

          <Section id="appearance">
            <P>
              The app is light or dark with your system. It has no switch of its
              own. The file tree, code, diagrams, and math follow the same
              colors. A stored website keeps its own design.
            </P>
          </Section>

          <Section id="errors">
            <P>
              When content can't be shown, the page says why. Most errors have a{' '}
              <B>Try again</B> button.
            </P>
            <Rows
              head={['Message', 'Meaning']}
              rows={[
                {
                  name: 'No provider found',
                  text: 'No storage provider that a browser can reach lists this CID. Content stored a moment ago can take a minute to appear.',
                },
                {
                  name: 'Providers did not answer',
                  text: 'Providers list the content, but none returned it. Try again in a moment.',
                },
                {
                  name: 'Nothing at this path',
                  text: 'The CID is stored, but it has no file or folder at that path. Open the root takes you to what it does hold.',
                },
                {
                  name: 'This site has a broken _redirects file',
                  text: "A line of the site's _redirects file breaks the format, and the page names it. Paths that exist still open.",
                },
                {
                  name: 'Content failed verification',
                  text: "Every provider returned bytes that don't match the CID, so nothing was shown.",
                },
                {
                  name: 'No DNSLink record',
                  text: 'The domain has no DNSLink record that points at a CID.',
                },
                {
                  name: 'Format not supported',
                  text: 'The content uses a format or a hash the gateway cannot read.',
                },
                {
                  name: 'No provider has this piece',
                  text: (
                    <>
                      No index lists a provider for the PieceCID. Name the
                      network or the provider with <C>?network=</C> and{' '}
                      <C>?provider=</C>.
                    </>
                  ),
                },
                {
                  name: 'Piece failed verification',
                  text: "Every provider returned bytes that don't match the PieceCID.",
                },
                {
                  name: 'Piece too large to verify here',
                  text: "The piece is over 2 GiB. The page links to the provider's copy, which nothing checks.",
                },
                {
                  name: 'Not enough room in this browser',
                  text: "The piece doesn't fit in the storage the browser allows.",
                },
              ]}
            />
          </Section>

          <Section id="limits">
            <List>
              <li>
                Content has to be on a provider that serves it over HTTPS.
                Content held only by IPFS peers loads through the public gateway
                or not at all.
              </li>
              <li>
                Blocks are checked with SHA-256. Other hashes aren't read.
              </li>
              <li>
                A piece shows nothing until it is verified, so a video in a
                piece can't start before the download ends. A download that
                stops starts again from zero.
              </li>
              <li>Text in a PDF can't be selected.</li>
              <li>
                Only the owner's wallet opens an upload. A share to another
                wallet, or to a session key, needs its share link.
              </li>
            </List>
          </Section>
        </article>
      </div>
    </Page>
  )
}

/** Show the help page. */
export function showHelp(): void {
  document.title = 'Help · filecoin.page'
  mount(<Help />)
}
