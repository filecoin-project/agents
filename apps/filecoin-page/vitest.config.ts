import { fileURLToPath, URL } from 'node:url'
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { playwright } from '@vitest/browser-playwright'
import { msw } from 'msw/vite'
import { defineConfig } from 'vitest/config'

const alias = { '@': fileURLToPath(new URL('./src', import.meta.url)) }

/**
 * Run the shared suites in Node and Chromium. Only the Worker tests need
 * the Cloudflare Vitest plugin. Playwright drives a separate build for E2E.
 *
 * @see https://vitest.dev/guide/projects
 * @see https://vitest.dev/guide/browser/
 */
export default defineConfig({
  test: {
    silent: 'passed-only',
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/*.test.ts'],
          exclude: ['test/worker.test.ts'],
        },
      },
      {
        plugins: [react(), tailwindcss(), msw({ mode: 'worker-only' })],
        // Prebundle the browser adapter before Vitest loads the first test.
        optimizeDeps: { include: ['iso-web/msw'] },
        resolve: { alias },
        test: {
          name: 'browser',
          include: ['test/*.test.ts', 'test/browser/*.test.tsx'],
          exclude: ['test/worker.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
        },
      },
      {
        plugins: [cloudflareTest({ config: true })],
        test: {
          name: 'worker',
          include: ['test/worker.test.ts'],
        },
      },
      {
        test: {
          name: 'e2e',
          environment: 'node',
          include: ['test/e2e/*.test.ts'],
          globalSetup: ['test/e2e/global-setup.ts'],
          // One profile at a time: the tests share the served app.
          fileParallelism: false,
          // A page waits up to 30 seconds for each step.
          testTimeout: 180_000,
        },
      },
    ],
  },
})
