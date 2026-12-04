import { GlobalWorkerOptions, getDocument, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ErrorNotice } from '../error.tsx'
import { Loading, type ViewProps, ZoomControls } from './shared.tsx'

GlobalWorkerOptions.workerSrc = workerUrl

/** Bytes pdf.js asks for at a time. */
const RANGE_CHUNK_BYTES = 512 * 1024

/**
 * A PDF, drawn by pdf.js. The document is read with range requests, so the
 * first page shows before the file has downloaded, and a page is drawn only
 * when it scrolls into view.
 *
 * @see https://mozilla.github.io/pdf.js/api/
 */
export default function PdfView({ url }: ViewProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const pages = useRef<HTMLDivElement>(null)
  const setZoom = useRef<(change: (zoom: number) => number) => void>(null)
  const [label, setLabel] = useState('')
  const [count, setCount] = useState<number>()
  const [error, setError] = useState<unknown>()

  useEffect(() => {
    const pane = scroller.current
    const list = pages.current
    if (pane == null || list == null) return
    let release = (): void => undefined
    let gone = false
    const task = getDocument({
      url,
      rangeChunkSize: RANGE_CHUNK_BYTES,
      disableAutoFetch: true,
      disableStream: true,
    })
    const start = async (): Promise<void> => {
      const document_ = await task.promise
      const first = await document_.getPage(1)
      if (gone) return
      const base = first.getViewport({ scale: 1 })
      let zoom = 1
      /** The scale that fits a page's width in the pane. */
      const fitScale = (): number =>
        Math.min(2, Math.max(0.25, (pane.clientWidth - 32) / base.width))
      const slots: {
        box: HTMLElement
        drawn: number
        task?: { cancel(): void }
      }[] = []

      const draw = async (index: number): Promise<void> => {
        const slot = slots[index]
        if (slot == null) return
        const scale = fitScale() * zoom
        if (slot.drawn === scale) return
        slot.drawn = scale
        slot.task?.cancel()
        const page: PDFPageProxy =
          index === 0 ? first : await document_.getPage(index + 1)
        const viewport = page.getViewport({ scale })
        const ratio = Math.min(window.devicePixelRatio || 1, 2)
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width * ratio)
        canvas.height = Math.floor(viewport.height * ratio)
        canvas.style.display = 'block'
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`
        const render = page.render({
          canvas,
          viewport,
          transform: [ratio, 0, 0, ratio, 0, 0],
        })
        slot.task = render
        try {
          await render.promise
          slot.box.replaceChildren(canvas)
        } catch {
          // A cancelled draw leaves the slot for the draw that replaced it.
        }
      }

      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries)
            if (entry.isIntersecting)
              void draw(Number((entry.target as HTMLElement).dataset.page))
        },
        { root: pane, rootMargin: '600px 0px' }
      )
      /** Size every slot for the current zoom, and draw again the ones in view. */
      const layout = (): void => {
        const scale = fitScale() * zoom
        setLabel(`${Math.round(scale * 100)}%`)
        for (const slot of slots) {
          slot.box.style.width = `${Math.floor(base.width * scale)}px`
          slot.box.style.height = `${Math.floor(base.height * scale)}px`
          observer.unobserve(slot.box)
          observer.observe(slot.box)
        }
      }
      for (let index = 0; index < document_.numPages; index++) {
        const box = document.createElement('div')
        box.className = 'pdf-page bg-white shadow-sm ring-1 ring-black/5'
        box.dataset.page = String(index)
        slots.push({ box, drawn: 0 })
      }
      list.replaceChildren(...slots.map((slot) => slot.box))
      setZoom.current = (change) => {
        zoom = Math.min(4, Math.max(0.5, change(zoom)))
        layout()
      }
      setCount(document_.numPages)
      layout()
      const resize = new ResizeObserver(layout)
      resize.observe(pane)
      release = () => {
        resize.disconnect()
        observer.disconnect()
        for (const slot of slots) slot.task?.cancel()
        list.replaceChildren()
      }
    }
    start().catch((failure: unknown) => {
      if (!gone) setError(failure)
    })
    return () => {
      gone = true
      release()
      void task.destroy()
    }
  }, [url])

  if (error != null) return <ErrorNotice error={error} />
  return (
    <div className="relative size-full bg-sunken">
      <div className="absolute inset-0 overflow-auto" ref={scroller}>
        <div
          className="grid justify-items-center gap-3 p-4 pb-20"
          ref={pages}
        />
      </div>
      {count == null ? (
        <Loading />
      ) : (
        <ZoomControls
          label={label}
          onZoomIn={() => setZoom.current?.((zoom) => zoom * 1.2)}
          onZoomOut={() => setZoom.current?.((zoom) => zoom / 1.2)}
        >
          <Button
            onClick={() => setZoom.current?.(() => 1)}
            size="sm"
            variant="ghost"
          >
            Fit
          </Button>
          <span className="px-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
            {count} {count === 1 ? 'page' : 'pages'}
          </span>
        </ZoomControls>
      )}
    </div>
  )
}
