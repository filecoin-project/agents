import '../../src/styles.css'
import { expect, test } from 'vitest'
import { render } from 'vitest-browser-react'
import ImageView from '../../src/app/views/image.tsx'
import type { ViewProps } from '../../src/app/views/shared.tsx'
import { TooltipProvider } from '../../src/components/ui/tooltip.tsx'

const svg = (width: number, height: number): string =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#0b62d6"/></svg>`
  )}`

/** Draw the viewer in a pane of a known size. */
function view(url: string) {
  const props = { url, name: 'pic.svg' } as ViewProps
  return render(
    <TooltipProvider>
      <div style={{ width: 400, height: 300, position: 'relative' }}>
        <ImageView {...props} />
      </div>
    </TooltipProvider>
  )
}

test('a small image opens at its own size, and the buttons zoom it', async () => {
  const screen = await view(svg(200, 100))
  const label = screen.container.querySelector('.zoom-label') as HTMLElement
  await expect.element(label).toHaveTextContent('100%')
  await screen.getByRole('button', { name: 'Zoom in' }).click()
  await expect.element(label).toHaveTextContent('125%')
  await screen.getByRole('button', { name: 'Zoom out' }).click()
  await screen.getByRole('button', { name: 'Zoom out' }).click()
  await expect.element(label).toHaveTextContent('80%')
  await screen.getByRole('button', { name: '100%' }).click()
  await expect.element(label).toHaveTextContent('100%')
})

test('a large image is fitted to the pane, and Fit returns to that', async () => {
  const screen = await view(svg(1600, 600))
  const label = screen.container.querySelector('.zoom-label') as HTMLElement
  // 400 / 1600.
  await expect.element(label).toHaveTextContent('25%')
  await screen.getByRole('button', { name: '100%' }).click()
  await expect.element(label).toHaveTextContent('100%')
  await screen.getByRole('button', { name: 'Fit' }).click()
  await expect.element(label).toHaveTextContent('25%')
})

test('the keyboard zooms the stage', async () => {
  const screen = await view(svg(200, 100))
  const label = screen.container.querySelector('.zoom-label') as HTMLElement
  await expect.element(label).toHaveTextContent('100%')
  const stage = screen.container.querySelector('.stage') as HTMLElement
  stage.focus()
  stage.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }))
  await expect.element(label).toHaveTextContent('125%')
  stage.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }))
  await expect.element(label).toHaveTextContent('100%')
})

test('an image that cannot be decoded is offered as a download', async () => {
  const screen = await view('data:image/png;base64,AAAA')
  await expect
    .element(screen.getByText('This image could not be shown.'))
    .toBeVisible()
  // Base UI gives the link the button role.
  await expect
    .element(screen.getByRole('button', { name: 'Download' }))
    .toHaveAttribute(
      'href',
      expect.stringMatching(/\?download=true&filename=pic\.svg$/)
    )
})
