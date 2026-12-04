import { GlobalWorkerOptions, getDocument, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { h, ICONS, icon } from '../dom.ts'
import type { View } from '../explorer.ts'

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
export const pdfView: View = async ({ pane, url, signal }) => {
  const task = getDocument({
    url,
    rangeChunkSize: RANGE_CHUNK_BYTES,
    disableAutoFetch: true,
    disableStream: true,
  })
  const document_ = await task.promise
  if (signal.aborted) {
    void task.destroy()
    return undefined
  }
  const pages = h('div', { class: 'pdf-pages' })
  const label = h('span', { class: 'zoom-label' }, '')
  let zoom = 1
  const first = await document_.getPage(1)
  const base = first.getViewport({ scale: 1 })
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
    const canvas = h('canvas', {
      width: Math.floor(viewport.width * ratio),
      height: Math.floor(viewport.height * ratio),
    })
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
    label.textContent = `${Math.round(scale * 100)}%`
    for (const slot of slots) {
      slot.box.style.width = `${Math.floor(base.width * scale)}px`
      slot.box.style.height = `${Math.floor(base.height * scale)}px`
      observer.unobserve(slot.box)
      observer.observe(slot.box)
    }
  }
  for (let index = 0; index < document_.numPages; index++) {
    const box = h('div', { class: 'pdf-page', 'data-page': String(index) })
    slots.push({ box, drawn: 0 })
    pages.append(box)
  }
  const setZoom = (next: number): void => {
    zoom = Math.min(4, Math.max(0.5, next))
    layout()
  }
  const control = (title: string, path: string, run: () => void): HTMLElement =>
    h(
      'button',
      {
        class: 'icon-button',
        type: 'button',
        title,
        'aria-label': title,
        onclick: run,
      },
      icon(path)
    )
  pane.append(
    pages,
    h(
      'div',
      { class: 'floating' },
      control('Zoom out', ICONS.minus, () => setZoom(zoom / 1.2)),
      label,
      control('Zoom in', ICONS.plus, () => setZoom(zoom * 1.2)),
      h(
        'button',
        { class: 'text-button', type: 'button', onclick: () => setZoom(1) },
        'Fit'
      ),
      h(
        'span',
        { class: 'zoom-label' },
        `${document_.numPages} ${document_.numPages === 1 ? 'page' : 'pages'}`
      )
    )
  )
  layout()
  const resize = new ResizeObserver(layout)
  resize.observe(pane)
  return () => {
    resize.disconnect()
    observer.disconnect()
    for (const slot of slots) slot.task?.cancel()
    void task.destroy()
  }
}
