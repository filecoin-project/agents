import '@pierre/words/styles.css'
import './math.css'
import dark from '@pierre/highlights/themes/pierre-dark'
import light from '@pierre/highlights/themes/pierre-light'
import { createHighlightsPlugin } from '@pierre/words/highlights'
import { Markdown, type PluginConfig } from '@pierre/words/react'
import { useEffect, useState } from 'react'
import { TextFile, type ViewProps } from './shared.tsx'

/** Highlights code fences. One plugin serves every Markdown file. */
const base: PluginConfig = {
  code: createHighlightsPlugin({ themes: { light, dark } }),
}

/**
 * The plugins with the diagram renderer, once a file has needed it. There is
 * one set for each setting of `remoteImages`: a diagram can hold an image
 * node, and a share loads no image from another site.
 */
const withDiagrams = new Map<boolean, Promise<PluginConfig>>()

/**
 * The plugins for a text. Pele, the Mermaid renderer, is a large chunk, so
 * it loads only for a file that holds a `mermaid` fence. Until it arrives
 * the diagram shows as its source.
 *
 * @see https://pele.run
 */
function usePlugins(text: string, remoteImages: boolean): PluginConfig {
  const needed = /^\s*(```|~~~)\s*mermaid\b/m.test(text)
  const [plugins, setPlugins] = useState(base)
  useEffect(() => {
    if (!needed) return
    let loading = withDiagrams.get(remoteImages)
    if (loading == null) {
      loading = Promise.all([
        import('pele'),
        import('@pierre/words/mermaid'),
      ]).then(([{ render }, { createMermaidPlugin }]) => ({
        ...base,
        mermaid: createMermaidPlugin({ render }, { images: remoteImages }),
      }))
      withDiagrams.set(remoteImages, loading)
    }
    let gone = false
    // Without the renderer the file still reads, so a failed load changes nothing.
    loading.then(
      (loaded) => {
        if (!gone) setPlugins(loaded)
      },
      () => undefined
    )
    return () => {
      gone = true
    }
  }, [needed, remoteImages])
  return plugins
}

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
 * `@pierre/highlights`, TeX math drawn as SVG, and `mermaid` fences drawn as
 * diagrams. A relative image or link resolves against the file's
 * own folder, so a README shows the pictures stored beside it. A share loads
 * no image from another site: the request would tell that site who opened
 * the share.
 *
 * @see https://words.pierre.computer/
 */
export default function MarkdownView(props: ViewProps) {
  return (
    <TextFile {...props}>{(text) => <Page {...props} text={text} />}</TextFile>
  )
}

/**
 * Mark a code block's Copy button for 2 seconds after a click, so the
 * styles can swap its icon for a check. `@pierre/words` does the copying.
 *
 * @param target - What was clicked inside the page.
 */
function markCopied(target: EventTarget) {
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLElement>('button[data-code-action="copy"]')
  if (button == null) return
  button.dataset.copied = ''
  setTimeout(() => delete button.dataset.copied, 2000)
}

/** The text of a Markdown file, drawn. */
function Page(props: ViewProps & { text: string }) {
  const { source, path, text } = props
  const directory = path.slice(0, -1)
  const plugins = usePlugins(text, source.remoteImages === true)
  return (
    <Markdown
      className="prose"
      // A code block is part of the page, and the file has its own Download.
      controls={{ code: { copy: true, download: false } }}
      math
      mode="static"
      onClick={(event) => markCopied(event.target)}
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
        if (key === 'href') return source.encrypted ? null : source.url(target)
        return source.url(target)
      }}
    >
      {text}
    </Markdown>
  )
}
