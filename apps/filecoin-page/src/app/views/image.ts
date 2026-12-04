import { h, ICONS, icon } from '../dom.ts'
import type { View } from '../explorer.ts'

/** The smallest and largest zoom, as a multiple of the image's own pixels. */
const MIN_SCALE = 0.02
const MAX_SCALE = 64

/**
 * An image with zoom and pan: wheel or pinch to zoom at the pointer, drag
 * to pan, double-click to switch between fit and 100%, and `+`, `-`, `0`,
 * `1` on the keyboard.
 */
export const imageView: View = ({ pane, url, name }) => {
  const image = h('img', { src: url, alt: name, draggable: 'false' })
  const stage = h('div', { class: 'stage', tabindex: '0' }, image)
  const label = h('span', { class: 'zoom-label' }, '')
  let scale = 1
  let x = 0
  let y = 0
  let fitted = true

  const apply = (): void => {
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
    label.textContent = `${Math.round(scale * 100)}%`
    // Past its own pixels an image shows them, instead of a blur.
    image.style.imageRendering = scale >= 4 ? 'pixelated' : 'auto'
  }
  const fitScale = (): number =>
    Math.min(
      1,
      stage.clientWidth / (image.naturalWidth || 1),
      stage.clientHeight / (image.naturalHeight || 1)
    )
  const center = (next: number): void => {
    scale = next
    x = (stage.clientWidth - image.naturalWidth * scale) / 2
    y = (stage.clientHeight - image.naturalHeight * scale) / 2
    apply()
  }
  const fitView = (): void => {
    fitted = true
    center(fitScale())
  }
  /** Zoom by a factor, keeping the point under the pointer where it is. */
  const zoomAt = (factor: number, clientX?: number, clientY?: number): void => {
    const box = stage.getBoundingClientRect()
    const px = (clientX ?? box.left + box.width / 2) - box.left
    const py = (clientY ?? box.top + box.height / 2) - box.top
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor))
    x = px - ((px - x) * next) / scale
    y = py - ((py - y) * next) / scale
    scale = next
    fitted = false
    apply()
  }

  image.addEventListener('load', fitView, { once: true })
  image.addEventListener('error', () => {
    stage.replaceChildren(
      h(
        'div',
        { class: 'notice quiet' },
        h('p', {}, 'This image could not be shown.')
      )
    )
  })
  stage.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault()
      // A pinch on a trackpad arrives as a wheel event with ctrlKey, in finer steps.
      zoomAt(
        Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)),
        event.clientX,
        event.clientY
      )
    },
    { passive: false }
  )
  const pointers = new Map<number, { x: number; y: number }>()
  let pinch = 0
  stage.addEventListener('pointerdown', (event) => {
    stage.setPointerCapture(event.pointerId)
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    stage.classList.add('dragging')
  })
  stage.addEventListener('pointermove', (event) => {
    const last = pointers.get(event.pointerId)
    if (last == null) return
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.size === 1) {
      x += event.clientX - last.x
      y += event.clientY - last.y
      fitted = false
      apply()
      return
    }
    const [a, b] = [...pointers.values()] as [
      { x: number; y: number },
      { x: number; y: number },
    ]
    const distance = Math.hypot(a.x - b.x, a.y - b.y)
    if (pinch > 0) zoomAt(distance / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2)
    pinch = distance
  })
  const release = (event: PointerEvent): void => {
    pointers.delete(event.pointerId)
    pinch = 0
    if (pointers.size === 0) stage.classList.remove('dragging')
  }
  stage.addEventListener('pointerup', release)
  stage.addEventListener('pointercancel', release)
  stage.addEventListener('dblclick', (event) => {
    if (scale === 1) fitView()
    else zoomAt(1 / scale, event.clientX, event.clientY)
  })
  stage.addEventListener('keydown', (event) => {
    if (event.key === '+' || event.key === '=') zoomAt(1.25)
    else if (event.key === '-') zoomAt(0.8)
    else if (event.key === '0') fitView()
    else if (event.key === '1') zoomAt(1 / scale)
    else return
    event.preventDefault()
  })
  const resize = new ResizeObserver(() => {
    if (fitted && image.naturalWidth > 0) fitView()
  })
  resize.observe(stage)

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
    stage,
    h(
      'div',
      { class: 'floating' },
      control('Zoom out', ICONS.minus, () => zoomAt(0.8)),
      label,
      control('Zoom in', ICONS.plus, () => zoomAt(1.25)),
      h(
        'button',
        { class: 'text-button', type: 'button', onclick: fitView },
        'Fit'
      ),
      h(
        'button',
        {
          class: 'text-button',
          type: 'button',
          onclick: () => zoomAt(1 / scale),
        },
        '100%'
      )
    )
  )
  return () => resize.disconnect()
}
