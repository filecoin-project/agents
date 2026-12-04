import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { NoPreview, type ViewProps, ZoomControls } from './shared.tsx'

/** The smallest and largest zoom, as a multiple of the image's own pixels. */
const MIN_SCALE = 0.02
const MAX_SCALE = 64

/** What the controls can ask of the stage. */
interface Stage {
  zoom(factor: number): void
  fit(): void
  actual(): void
}

/**
 * An image with zoom and pan: wheel or pinch to zoom at the pointer, drag
 * to pan, double-click to switch between fit and 100%, and `+`, `-`, `0`,
 * `1` on the keyboard. The transform is written to the element directly: a
 * drag moves it every frame, which is too often to go through React.
 */
export default function ImageView({ url, name, saveAs }: ViewProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const controls = useRef<Stage>(null)
  const [label, setLabel] = useState('')
  const [dragging, setDragging] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const stage = stageRef.current
    const image = imageRef.current
    if (stage == null || image == null) return
    let scale = 1
    let x = 0
    let y = 0
    let fitted = true

    const apply = (): void => {
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
      setLabel(`${Math.round(scale * 100)}%`)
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
      // A stage with no size yet, as in a hidden tab, would give a scale of 0, and the next zoom would divide by it.
      center(Math.max(fitScale(), MIN_SCALE))
    }
    /** Zoom by a factor, keeping the point under the pointer where it is. */
    const zoomAt = (
      factor: number,
      clientX?: number,
      clientY?: number
    ): void => {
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
    controls.current = {
      zoom: (factor) => zoomAt(factor),
      fit: fitView,
      actual: () => zoomAt(1 / scale),
    }

    const abort = new AbortController()
    const { signal } = abort
    if (image.complete && image.naturalWidth > 0) fitView()
    else image.addEventListener('load', fitView, { once: true, signal })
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
      { passive: false, signal }
    )
    const pointers = new Map<number, { x: number; y: number }>()
    let pinch = 0
    stage.addEventListener(
      'pointerdown',
      (event) => {
        stage.setPointerCapture(event.pointerId)
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
        setDragging(true)
      },
      { signal }
    )
    stage.addEventListener(
      'pointermove',
      (event) => {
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
        if (pinch > 0)
          zoomAt(distance / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2)
        pinch = distance
      },
      { signal }
    )
    const release = (event: PointerEvent): void => {
      pointers.delete(event.pointerId)
      pinch = 0
      if (pointers.size === 0) setDragging(false)
    }
    stage.addEventListener('pointerup', release, { signal })
    stage.addEventListener('pointercancel', release, { signal })
    stage.addEventListener(
      'dblclick',
      (event) => {
        if (scale === 1) fitView()
        else zoomAt(1 / scale, event.clientX, event.clientY)
      },
      { signal }
    )
    stage.addEventListener(
      'keydown',
      (event) => {
        if (event.key === '+' || event.key === '=') zoomAt(1.25)
        else if (event.key === '-') zoomAt(0.8)
        else if (event.key === '0') fitView()
        else if (event.key === '1') zoomAt(1 / scale)
        else return
        event.preventDefault()
      },
      { signal }
    )
    const resize = new ResizeObserver(() => {
      if (fitted && image.naturalWidth > 0) fitView()
    })
    resize.observe(stage)
    return () => {
      abort.abort()
      resize.disconnect()
    }
  }, [])

  if (failed)
    return (
      <NoPreview name={saveAs ?? name} title={name} url={url}>
        This image could not be shown.
      </NoPreview>
    )
  return (
    <div className="fp-checker relative size-full overflow-hidden">
      <div
        className={cn(
          'stage absolute inset-0 touch-none overflow-hidden outline-none select-none',
          dragging ? 'cursor-grabbing' : 'cursor-grab'
        )}
        ref={stageRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the stage takes the zoom keys
        tabIndex={0}
      >
        <img
          alt={name}
          className="absolute top-0 left-0 max-w-none origin-top-left will-change-transform"
          draggable={false}
          onError={() => setFailed(true)}
          ref={imageRef}
          src={url}
        />
      </div>
      <ZoomControls
        label={label}
        onZoomIn={() => controls.current?.zoom(1.25)}
        onZoomOut={() => controls.current?.zoom(0.8)}
      >
        <Button
          onClick={() => controls.current?.fit()}
          size="sm"
          variant="ghost"
        >
          Fit
        </Button>
        <Button
          onClick={() => controls.current?.actual()}
          size="sm"
          variant="ghost"
        >
          100%
        </Button>
      </ZoomControls>
    </div>
  )
}
