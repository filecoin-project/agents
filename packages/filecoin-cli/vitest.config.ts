import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // The contract and installer tests start subprocesses with their own timeouts.
    testTimeout: 20_000,
  },
})
