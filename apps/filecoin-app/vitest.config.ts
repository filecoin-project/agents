import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    isolate: false,
    maxWorkers: 2,
    // Root Vitest runs group projects by worker limit.
    sequence: { groupOrder: 1 },
  },
})
