/**
 * The apex page: one box that takes a CID, a DNSLink name, or a share link.
 *
 * @module
 */

import { contentUrl, dnslinkUrl, parseAddressInput } from '../shared/address.ts'
import { h, ICONS, icon } from './dom.ts'

/**
 * Show the home page.
 *
 * @param app - The element to fill.
 */
export function showHome(app: HTMLElement): void {
  const input = h('input', {
    type: 'text',
    name: 'address',
    placeholder: 'CID, ipfs:// link, domain, or share link',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    'aria-label': 'Address',
  })
  const problem = h('p', { class: 'problem', role: 'alert' }, '')
  const open = (event: Event): void => {
    event.preventDefault()
    const parsed = parseAddressInput(input.value)
    if (parsed == null) {
      problem.textContent = 'That is not a CID, a domain, or a share link.'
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
      problem.textContent =
        error instanceof Error
          ? error.message
          : 'That address cannot be opened.'
    }
  }
  const point = (path: string, title: string, text: string): HTMLElement =>
    h(
      'li',
      {},
      icon(path, 20),
      h('div', {}, h('strong', {}, title), h('p', {}, text))
    )
  app.replaceChildren(
    h(
      'main',
      { class: 'home' },
      h('h1', {}, 'filecoin.page'),
      h(
        'p',
        { class: 'lede' },
        'Open anything stored on Filecoin. Your browser fetches it from storage providers, verifies it, and decrypts it. No server in between reads it.'
      ),
      h(
        'form',
        { class: 'ask wide', onsubmit: open },
        input,
        h('button', { class: 'button primary', type: 'submit' }, 'Open')
      ),
      problem,
      h(
        'ul',
        { class: 'points' },
        point(
          ICONS.shield,
          'Verified',
          'Every block is checked against its CID before any of it is shown.'
        ),
        point(
          ICONS.lock,
          'Private',
          'Share links are decrypted in this browser. The key never leaves the page.'
        ),
        point(
          ICONS.files,
          'Web pages, files, and folders',
          'A folder with an index.html opens as a web page. Anything else opens in a viewer or a file tree.'
        )
      )
    )
  )
  input.focus()
}
