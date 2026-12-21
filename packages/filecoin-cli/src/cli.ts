import { defineCli } from 'clipact'
import pkg from '../package.json' with { type: 'json' }
import { commands } from './commands/index.ts'
import { store } from './config.ts'
import { errors } from './errors.ts'
import { globals } from './globals.ts'

/**
 * The `filecoin` CLI. Command definitions use viem's unit helpers for USDFC
 * amounts. Each handler loads on demand, so `--help`, `--version`, and
 * `schema` run without loading synapse-core.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md
 */
export const cli = defineCli({
  name: 'filecoin',
  version: pkg.version,
  description: 'Store files and folders on Filecoin and get retrieval links',
  envPrefix: 'FILECOIN',
  globals,
  store,
  commands,
  skills: new URL('../skills/', import.meta.url),
  update: {
    npm: 'filecoin',
    manifestUrl: 'https://api.filecoin.io/latest.json',
  },
  mapError: () => import('./map-error.ts'),
  errors,
})
