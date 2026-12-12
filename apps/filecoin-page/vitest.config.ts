import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

const alias = { '@': fileURLToPath(new URL('./src', import.meta.url)) }

/**
 * Three kinds of test, each a Vitest project:
 *
 * - `node` runs the retrieval engine and the shared code in Node.js.
 * - `browser` runs the same tests again in Chromium, where the code runs
 *   for real, and renders components there with Vitest Browser Mode.
 * - `e2e` builds and serves the app, and drives whole pages with Playwright.
 *
 * This file is separate from `vite.config.ts`, so no test loads the
 * Cloudflare plugin. Only `e2e` needs the Worker, and it serves the build.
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
        },
      },
      {
        plugins: [react(), tailwindcss()],
        resolve: { alias },
        test: {
          name: 'browser',
          include: ['test/*.test.ts', 'test/browser/*.test.tsx'],
          // The Cloudflare Worker runs on the edge, not in a browser (and Chromium strips forbidden `Sec-*` request headers).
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
