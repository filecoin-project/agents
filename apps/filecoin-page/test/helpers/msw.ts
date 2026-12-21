import { network } from 'virtual:msw'
import { afterAll, afterEach, beforeAll } from 'vitest'

// Vite selects the Node interceptor or the browser service worker.
// https://mswjs.io/guides/integrations/vite
network.configure({ onUnhandledFrame: 'error', context: { quiet: true } })
beforeAll(() => network.enable())
afterEach(() => network.resetHandlers())
afterAll(() => network.disable())

export { network as msw }
