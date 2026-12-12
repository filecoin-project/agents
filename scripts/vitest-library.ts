import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

/**
 * Run the same library tests in Node.js and headless Chromium.
 * @see https://vitest.dev/guide/browser/
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    projects: [
      { test: { name: 'node' } },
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
