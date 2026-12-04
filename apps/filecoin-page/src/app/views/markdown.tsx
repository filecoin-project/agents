import '@pierre/words/styles.css'
import dark from '@pierre/highlights/themes/pierre-dark'
import light from '@pierre/highlights/themes/pierre-light'
import { createHighlightsPlugin } from '@pierre/words/highlights'
import { Markdown } from '@pierre/words/react'
import { TextFile, type ViewProps } from './shared.tsx'

/** Highlights code fences. One plugin serves every Markdown file. */
const plugins = { code: createHighlightsPlugin({ themes: { light, dark } }) }

/** Resolve a relative reference against a file's directory. Returns `undefined` when it climbs above the root. */
function resolvePath(
  directory: readonly string[],
  reference: string
): string[] | undefined {
  const [pathPart = ''] = reference.split(/[?#]/)
  const out = pathPart.startsWith('/') ? [] : [...directory]
  for (const raw of pathPart.split('/')) {
    if (raw === '' || raw === '.') continue
    if (raw === '..') {
      if (out.length === 0) return undefined
      out.pop()
      continue
    }
    try {
      out.push(decodeURIComponent(raw))
    } catch {
      out.push(raw)
    }
  }
  return out
}

/**
 * Markdown, drawn by `@pierre/words` with code fences highlighted by
 * `@pierre/highlights`. A relative image or link resolves against the file's
 * own folder, so a README shows the pictures stored beside it. A share loads
 * no image from another site: the request would tell that site who opened
 * the share.
 *
 * @see https://words.pierre.computer/
 */
export default function MarkdownView(props: ViewProps) {
  const { source, path } = props
  const directory = path.slice(0, -1)
  return (
    <TextFile {...props}>
      {(text) => (
        <Markdown
          className="prose"
          mode="static"
          plugins={plugins}
          urlTransform={(url, key) => {
            if (url.startsWith('#')) return url
            if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) {
              if (!/^(https?:|mailto:|\/\/)/i.test(url)) return null
              return key === 'src' && !source.remoteImages ? null : url
            }
            const target = resolvePath(directory, url)
            if (target == null) return null
            // A share keeps file names out of the address bar, so its links between files are dropped.
            if (key === 'href')
              return source.encrypted ? null : source.url(target)
            return source.url(target)
          }}
        >
          {text}
        </Markdown>
      )}
    </TextFile>
  )
}
