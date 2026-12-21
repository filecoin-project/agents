/**
 * Inspect a consumer bundle under Bun. Vitest runs the assertions in Node.
 * @see https://bun.com/docs/bundler
 */
import { build, Transpiler } from 'bun'

const [entry, names] = process.argv.slice(2)
const { outputs, metafile } = await build({
  entrypoints: ['consumer.ts'],
  files: { 'consumer.ts': `export ${names ?? '*'} from '${entry}'` },
  packages: 'external',
  metafile: true,
  // For internal boundaries, follow imports even in side-effect-free modules.
  // Public export tests need the normal tree shaking a consumer gets.
  ignoreDCEAnnotations: names === undefined,
})
if (!metafile) throw new Error('Bun did not return a build metafile')

// Bun 1.5 omits external imports from outputs[].imports in the metafile.
const parser = new Transpiler({ loader: 'js' })
const imports = parser
  .scanImports(await outputs[0].text())
  .map((item) => item.path)
process.stdout.write(
  JSON.stringify({ inputs: Object.keys(metafile.inputs), imports })
)
