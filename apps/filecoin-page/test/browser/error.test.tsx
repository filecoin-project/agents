import { expect, test } from 'vitest'
import { render } from 'vitest-browser-react'
import { ErrorNotice } from '../../src/app/error.tsx'
import { RetrievalError } from '../../src/ipfs/errors.ts'

test('a retrieval code gets its own title and next step', async () => {
  const screen = await render(
    <ErrorNotice error={new RetrievalError('not-found', 'no link named x')} />
  )
  await expect
    .element(screen.getByRole('heading'))
    .toHaveTextContent('Nothing at this path')
  await expect
    .element(screen.getByText(/it has no file or folder here/))
    .toBeVisible()
  await expect
    .element(screen.getByRole('button', { name: 'Try again' }))
    .toBeVisible()
})

test('an error without a code shows its own message', async () => {
  const screen = await render(<ErrorNotice error={new Error('disk on fire')} />)
  await expect
    .element(screen.getByRole('heading'))
    .toHaveTextContent('Something went wrong')
  await expect.element(screen.getByText(/disk on fire/)).toBeVisible()
})

test('the service worker notice shows the reason it was given', async () => {
  const error = Object.assign(new Error('Private windows have none'), {
    code: 'no-service-worker',
  })
  const screen = await render(<ErrorNotice error={error} />)
  await expect
    .element(screen.getByRole('heading'))
    .toHaveTextContent('Service worker unavailable')
  await expect
    .element(screen.getByText(/Private windows have none/))
    .toBeVisible()
})
