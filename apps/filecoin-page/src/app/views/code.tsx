import { File } from '@pierre/diffs/react'
import { TextFile, type ViewProps } from './shared.tsx'

/**
 * A source file with syntax highlighting, drawn by `@pierre/diffs` with the
 * `@pierre/highlights` tokenizer. The language comes from the file's name.
 *
 * @see https://diffs.com/docs
 */
export default function CodeView(props: ViewProps) {
  return (
    <TextFile {...props}>
      {(text) => (
        <File
          className="fp-code"
          file={{ name: props.name, contents: text }}
          options={{
            preferredHighlighter: 'highlights',
            themeType: 'system',
            disableFileHeader: true,
            overflow: 'scroll',
          }}
        />
      )}
    </TextFile>
  )
}
