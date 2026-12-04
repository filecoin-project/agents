import { File } from '@pierre/diffs'
import type { View } from '../explorer.ts'
import { loadText } from './text.ts'

/**
 * A source file with syntax highlighting, drawn by `@pierre/diffs` with the
 * `@pierre/highlights` tokenizer. The language comes from the file's name.
 *
 * @see https://diffs.com/docs
 */
export const codeView: View = async (context) => {
  const text = await loadText(context)
  if (text == null || context.signal.aborted) return undefined
  const file = new File({
    preferredHighlighter: 'highlights',
    themeType: 'system',
    disableFileHeader: true,
    overflow: 'scroll',
  })
  file.render({
    file: { name: context.name, contents: text },
    containerWrapper: context.pane,
  })
  return () => file.cleanUp()
}
