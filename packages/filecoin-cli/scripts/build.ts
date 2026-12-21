/**
 * Bundle the npm CLI for Node.js. Split dynamic imports so handlers load on
 * demand and copy the plugin skills for `filecoin skills install`.
 *
 * @see https://bun.com/docs/bundler
 */
import { cp, rm } from 'node:fs/promises'
import { build } from 'bun'

// Remove hashed chunks left over from previous builds.
await rm('dist', { recursive: true, force: true })

// The plugin's `skills/` directory is the only source; this copy is gitignored.
await rm('skills', { recursive: true, force: true })
await cp('../../plugins/filecoin/skills', 'skills', { recursive: true })

const { metafile } = await build({
  metafile: true,
  entrypoints: ['src/main.ts'],
  outdir: 'dist',
  target: 'node',
  format: 'esm',
  splitting: true,
  naming: { chunk: 'chunks/[name]-[hash].[ext]' },
  minify: true,
  sourcemap: 'linked',
  // npm installs the platform binary. Only the standalone build embeds it.
  external: ['@hugomrdias/commp-native'],
})

if (!metafile) throw new Error('Bun did not return a build metafile')

// Follow static imports only. The put definition imports viem's unit helpers
// for USDFC formatting. Handlers and the storage SDK must stay lazy.
const startup = new Set(['./main.js'])
for (const path of startup) {
  const { imports, inputs } = metafile.outputs[path]
  for (const item of imports) {
    if (item.kind === 'import-statement') startup.add(item.path)
  }
  for (const [source, { bytesInOutput }] of Object.entries(inputs)) {
    if (!bytesInOutput) continue
    if (
      source.startsWith('src/handlers/') ||
      source.includes('/@filoz/synapse-core/') ||
      (source.includes('/viem/') && !source.includes('/utils/unit/'))
    ) {
      throw new Error(`Unexpected CLI startup dependency: ${source}`)
    }
  }
}

const largest = Object.entries(metafile.outputs)
  .filter(([file]) => file.endsWith('.js'))
  .sort(([, a], [, b]) => b.bytes - a.bytes)
  .slice(0, 8)
  .map(
    ([file, { bytes }]) =>
      `${(bytes / 1024).toFixed(1).padStart(8)} KiB  ${file}`
  )
process.stdout.write(`${largest.join('\n')}\n`)
