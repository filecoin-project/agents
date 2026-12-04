import { NoPreview, type ViewProps } from './shared.tsx'

/** A file no viewer opens: its CID and a download button. The toolbar has its size. */
export default function BinaryView({
  stat,
  name,
  saveAs,
  url,
  source,
}: ViewProps) {
  return (
    <NoPreview name={saveAs ?? name} title={name} url={url}>
      No preview for this type.
      {!source.encrypted && (
        <span className="mt-2 block font-mono text-xs break-all">
          {stat.cid}
        </span>
      )}
    </NoPreview>
  )
}
