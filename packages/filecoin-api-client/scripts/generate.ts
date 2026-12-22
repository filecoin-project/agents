/**
 * Generates `src/schema.ts` from filecoin-api's committed `openapi.json` with
 * openapi-typescript. With `--check`, exits with an error instead of writing
 * when `src/schema.ts` is out of date.
 *
 * Run the generator with `bun x` so it installs its TypeScript 5 peer.
 * The workspace uses TypeScript 7, which lacks the compiler API it needs.
 *
 * @see https://openapi-ts.dev/cli
 */
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SPEC = new URL('../../../apps/filecoin-api/openapi.json', import.meta.url)
const OUTPUT = new URL('../src/schema.ts', import.meta.url)

const { values } = parseArgs({ options: { check: { type: 'boolean' } } })

const schema = execFileSync(
  'bun',
  ['x', 'openapi-typescript@7.13.0', fileURLToPath(SPEC)],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
)

if (!values.check) {
  await writeFile(OUTPUT, schema)
} else if ((await readFile(OUTPUT, 'utf8')) !== schema) {
  process.stderr.write(
    'src/schema.ts is out of date with apps/filecoin-api/openapi.json. Run `bun run gen` in packages/filecoin-api-client.\n'
  )
  process.exitCode = 1
}
