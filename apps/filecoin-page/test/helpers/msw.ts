import { setup } from 'iso-web/msw'
import { afterAll, afterEach, beforeAll } from 'vitest'

/** One MSW interceptor per test file in Node, Chromium, and workerd. */
export const msw = setup()
const strict = { onUnhandledFrame: 'error' } as const

beforeAll(async () => {
  await msw.start({
    node: strict,
    browser: { ...strict, quiet: true },
    cloudflare: strict,
  })
})
afterEach(() => msw.resetHandlers())
afterAll(() => msw.stop())
