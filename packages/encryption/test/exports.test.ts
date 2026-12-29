import {
  COMMITMENT_KEY as KEYSMITH_COMMITMENT_KEY,
  MAX_CHAIN_LENGTH,
} from '@filoz/keysmith'
import * as fee from 'filecoin-encryption-envelope'
import { assert, test } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import * as archive from '../src/archive.ts'
import * as car from '../src/car/index.ts'
import * as envelope from '../src/envelope.ts'
import * as errors from '../src/errors.ts'
import * as grant from '../src/grant.ts'
import * as groupKey from '../src/group-key.ts'
import * as main from '../src/index.ts'
import {
  fromBase64url,
  isValidPrivateKey,
  toBase64url,
} from '../src/internal/bytes.ts'
import {
  CHUNK_SIZE,
  COMMITMENT_KEY,
  ENVELOPE_PROBE_BYTES,
  FEE_MAX_ENCODED_OBJECT_SIZE,
  FEE_TAG_SIZE,
  MAX_GRANT_DEPTH,
} from '../src/internal/constants.ts'
import * as share from '../src/share.ts'
import * as utils from '../src/utils.ts'

/** Each entry point, by subpath: static imports, so a browser bundle holds them. */
const ENTRY_POINTS: Record<string, object> = {
  '.': main,
  './archive': archive,
  './car': car,
  './envelope': envelope,
  './errors': errors,
  './grant': grant,
  './group-key': groupKey,
  './share': share,
  './utils': utils,
}

/**
 * Functions that return a group key or a Grant's key, which no entry point may
 * export. The key resolvers return a piece key by design: see their JSDoc.
 */
const KEY_HOLDERS = [
  'openGrantWithKey',
  'openSessionGrants',
  'newPieceKey',
  'grantForWrite',
  'grantForPiece',
]

test('no entry point exports a function that returns a group key or a Grant key', () => {
  assert.deepEqual(
    Object.keys(ENTRY_POINTS).sort(),
    Object.keys(pkg.exports).sort()
  )
  for (const [subpath, module] of Object.entries(ENTRY_POINTS)) {
    assert.deepEqual(
      KEY_HOLDERS.filter((name) => name in module),
      [],
      subpath
    )
  }
})

test('every public subpath publishes matching JavaScript and type declarations', () => {
  const expected = Object.fromEntries(
    Object.entries(pkg.exports).map(([subpath, source]) => {
      const base = source.replace('./src/', './dist/').replace(/\.ts$/, '')
      return [subpath, { types: `${base}.d.ts`, default: `${base}.js` }]
    })
  )
  assert.deepEqual(pkg.publishConfig.exports, expected)
})

test('inlined protocol constants match FEE and Keysmith', () => {
  assert.strictEqual(CHUNK_SIZE, fee.constants.DEFAULT_CHUNK_SIZE)
  assert.strictEqual(ENVELOPE_PROBE_BYTES, fee.constants.MAX_ENVELOPE_SIZE)
  assert.strictEqual(FEE_TAG_SIZE, fee.constants.TAG_SIZE)
  assert.strictEqual(
    FEE_MAX_ENCODED_OBJECT_SIZE,
    fee.constants.MAX_ENCODED_OBJECT_SIZE
  )
  assert.strictEqual(MAX_GRANT_DEPTH, MAX_CHAIN_LENGTH - 1)
  assert.strictEqual(COMMITMENT_KEY, KEYSMITH_COMMITMENT_KEY)
  assert.strictEqual(utils.ENCRYPTED_FILE_NAME, envelope.ENCRYPTED_FILE_NAME)
})

test('base64url round-trips and refuses non-canonical or malformed input', () => {
  for (let len = 1; len <= 64; len++) {
    const bytes = new Uint8Array(len)
    for (let i = 0; i < len; i++) bytes[i] = (i * 37 + len) & 0xff
    const encoded = toBase64url(bytes)
    assert.deepEqual(fromBase64url(encoded), bytes)
  }
  assert.strictEqual(toBase64url(new Uint8Array(0)), '')
  assert.strictEqual(fromBase64url(''), undefined)
  assert.strictEqual(fromBase64url('A'), undefined)
  assert.strictEqual(fromBase64url('AB'), undefined)
  assert.strictEqual(fromBase64url('AAB'), undefined)
  assert.strictEqual(fromBase64url('AA=='), undefined)
  assert.strictEqual(fromBase64url('AA+/'), undefined)
  assert.deepEqual(fromBase64url('AA'), new Uint8Array([0]))
  assert.deepEqual(fromBase64url('AAA'), new Uint8Array([0, 0]))
})

test('isValidPrivateKey enforces secp256k1 scalar bounds [1, n - 1]', () => {
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const hex = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`
  assert.strictEqual(isValidPrivateKey(hex(0n)), false)
  assert.strictEqual(isValidPrivateKey(hex(1n)), true)
  assert.strictEqual(isValidPrivateKey(hex(n - 1n)), true)
  assert.strictEqual(isValidPrivateKey(hex(n)), false)
  assert.strictEqual(isValidPrivateKey(hex(n + 1n)), false)
  assert.strictEqual(isValidPrivateKey(`0x${'f'.repeat(64)}`), false)
  assert.strictEqual(isValidPrivateKey(`0x${'1'.repeat(63)}`), false)
  assert.strictEqual(isValidPrivateKey(`0x${'1'.repeat(65)}`), false)
  assert.strictEqual(isValidPrivateKey(`0X${'1'.repeat(64)}`), false)
  assert.strictEqual(isValidPrivateKey(`0x${'g'.repeat(64)}`), false)
})

/**
 * Bundle a module and report its inputs and emitted imports relative to the package.
 * @see https://esbuild.github.io/api/#metafile
 */
async function bundle(entry: string, names = '*') {
  const { build } = await import('esbuild')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const { metafile } = await build({
    absWorkingDir: root,
    stdin: {
      contents: `export ${names} from '${entry}'`,
      resolveDir: root,
    },
    bundle: true,
    format: 'esm',
    packages: 'external',
    metafile: true,
    write: false,
  })
  return metafile
}

/** Return the external imports left in a consumer's {@link bundle} after tree shaking. */
async function dependencies(entry: keyof typeof pkg.exports, names = '*') {
  const metafile = await bundle(pkg.exports[entry], names)
  return new Set(
    Object.values(metafile.outputs).flatMap((output) =>
      output.imports.map((item) => item.path)
    )
  )
}

/** Check the paths in a {@link bundle} for excluded modules and their subpaths. */
function assertExcludes(paths: Iterable<string>, excluded: readonly string[]) {
  const unexpected = [...paths].filter((path) =>
    excluded.some((dep) => path === dep || path.startsWith(`${dep}/`))
  )
  assert.deepEqual(unexpected, [])
}

const nodeTest = test.skipIf(typeof window !== 'undefined')

// Start at each module because the public entry points also re-export siblings.
nodeTest.each([
  [
    'share/open.ts',
    [
      'share/create.ts',
      'keys.ts',
      'grant.ts',
      'group-key.ts',
      'internal/opened-grant.ts',
      'internal/grant-text.ts',
    ],
  ],
  [
    'archive.ts',
    [
      'envelope.ts',
      'envelope/encrypt.ts',
      'envelope/decrypt.ts',
      'car/pack.ts',
      'car/unpack.ts',
      'keys.ts',
      'grant.ts',
      'group-key.ts',
      'share.ts',
    ],
  ],
  ['envelope/header.ts', ['car', 'keys.ts']],
  [
    'internal/owner-key.ts',
    [
      'grant.ts',
      'keys.ts',
      'internal/opened-grant.ts',
      'internal/grant-text.ts',
    ],
  ],
] as const)('%s has no runtime dependency on %j', async (entry, excluded) => {
  const { inputs } = await bundle(`./src/${entry}`)
  assert.ok(`src/${entry}` in inputs)
  assertExcludes(
    Object.keys(inputs),
    excluded.map((dep) => `src/${dep}`)
  )
})

nodeTest(
  'utilities bundle without dependencies and access keys need only iso-base/rfc4648',
  async () => {
    assert.deepEqual(await dependencies('./utils'), new Set())
    assert.deepEqual(
      await dependencies('./share', '{ accessKeyText, parseAccessKey }'),
      new Set(['iso-base/rfc4648'])
    )
  }
)

nodeTest(
  'share link parsing and formatting need only CID and base64url support',
  async () => {
    assert.deepEqual(
      await dependencies('./share', '{ parseShareLink, formatShareLink }'),
      new Set(['@filecoin-project/unixfs/cid', 'iso-base/rfc4648'])
    )
  }
)

nodeTest.each([
  [
    './share',
    '{ shareKeyResolver, shareOwner }',
    ['filecoin-encryption-envelope'],
  ],
  ['./archive', '*', ['viem', '@filecoin-project/unixfs/importer']],
  ['./car', '*', ['viem', 'filecoin-encryption-envelope']],
  [
    './car',
    '{ layout, unpackInnerCar }',
    ['@filoz/keysmith', '@filecoin-project/unixfs/importer'],
  ],
  [
    './envelope',
    '{ readEnvelopeHeader, isEnvelope }',
    ['viem', '@filecoin-project/car'],
  ],
  ['./envelope', '{ ownerKeyResolver }', ['viem/accounts']],
] as const)('%s %s bundles without %j', async (entry, names, excluded) => {
  assertExcludes(await dependencies(entry, names), excluded)
})
