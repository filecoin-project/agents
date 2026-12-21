import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

/**
 * Run the same library tests in Node.js and headless Chromium.
 * @see https://vitest.dev/guide/browser/
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    maxWorkers: 2,
    // Root Vitest runs group projects by worker limit.
    sequence: { groupOrder: 1 },
    projects: [
      { test: { name: 'node', isolate: false } },
      {
        test: {
          name: 'browser',
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
        },
      },
    ],
  },
})
