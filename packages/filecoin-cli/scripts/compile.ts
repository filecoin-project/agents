/**
 * Compiles `src/main.ts` into a standalone AOT executable with Bun 1.5
 * (`bun compile`), embedding `skills/` copied from the filecoin plugin.
 * Output stays under `dist-bin/` (gitignored and excluded from npm `files`) so
 * the npm package continues shipping only the JS bundle.
 *
 * Set `BUN` to point at a specific Bun binary (for example Bun 1.5 canary while
 * 1.5 is unreleased). Pass `--outfile <path>` or a positional path to override
 * the default `dist-bin/filecoin-<os>-<arch>[.exe]` path.
 *
 * @see https://github.com/filecoin-project/agents/issues/259
 */
import { spawn } from 'node:child_process'
import { cp, mkdir, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { defaultBinaryPath } from './binary-path.ts'

/**
 * Parse an optional `--outfile <path>`, `--outfile=<path>`, or positional
 * output path from `argv`.
 */
function parseOutfile(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--outfile') {
      const next = argv[i + 1]
      if (!next) {
        throw new Error('--outfile requires a path')
      }
      return next
    }
    if (arg?.startsWith('--outfile=')) {
      const value = arg.slice('--outfile='.length)
      if (!value) {
        throw new Error('--outfile requires a path')
      }
      return value
    }
    if (arg && !arg.startsWith('-')) {
      return arg
    }
  }
  return defaultBinaryPath()
}

/** Spawn `command` with inherited stdio and reject on non-zero exit. */
function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(
          new Error(
            `Could not find "${command}". Install Bun 1.5 (or canary) or set BUN to its path.`
          )
        )
        return
      }
      reject(error)
    })
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve()
        return
      }
      const detail = signal ? `signal ${signal}` : `exit code ${code}`
      reject(new Error(`${command} compile failed with ${detail}`))
    })
  })
}

const outfile = parseOutfile(process.argv.slice(2))
const bun = process.env.BUN || 'bun'

// The plugin's `skills/` directory is the only source; this copy is gitignored.
await rm('skills', { recursive: true, force: true })
await cp('../../plugins/filecoin/skills', 'skills', { recursive: true })

await mkdir(dirname(outfile), { recursive: true })
await rm(outfile, { force: true })

await run(bun, [
  'compile',
  // Prevent Bun from re-entering package.json's own "compile" script.
  '--no-script',
  'src/main.ts',
  '--trim',
  '--trim-locales=en',
  '--disallow-code-generation-from-strings',
  '--no-compile-function-source',
  '--no-compile-autoload-dotenv',
  '--no-compile-autoload-bunfig',
  '--asset',
  './skills',
  '--outfile',
  outfile,
])

const { size } = await stat(outfile)
const mib = (size / (1024 * 1024)).toFixed(1).padStart(6)
process.stdout.write(`${mib} MiB  ${outfile}\n`)
