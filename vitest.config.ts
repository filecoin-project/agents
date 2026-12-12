import { defineConfig } from 'vitest/config'

/** Run local selections across workspaces. Turbo runs each package's own config. */
export default defineConfig({
  test: {
    projects: ['apps/*/vitest.config.ts', 'packages/*/vitest.config.ts'],
    silent: 'passed-only',
  },
})
