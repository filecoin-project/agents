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
 * Bundle a consumer's imports and inspect the packages left after tree shaking.
 * @see https://esbuild.github.io/api/#metafile
 */
async function dependencies(entry: keyof typeof pkg.exports, names = '*') {
  const { build } = await import('esbuild')
  const { fileURLToPath } = await import('node:url')
  const { metafile } = await build({
    stdin: {
      contents: `export ${names} from '${pkg.exports[entry]}'`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'esm',
    packages: 'external',
    metafile: true,
    write: false,
  })
  return new Set(
    Object.values(metafile.outputs).flatMap((output) =>
      output.imports.map((item) => item.path)
    )
  )
}

const nodeTest = test.skipIf(typeof window !== 'undefined')

nodeTest('utilities and access keys bundle without dependencies', async () => {
  assert.deepEqual(await dependencies('./utils'), new Set())
  assert.deepEqual(
    await dependencies('./share', '{ accessKeyText, parseAccessKey }'),
    new Set()
  )
})

nodeTest(
  'share link parsing and formatting need only CID support',
  async () => {
    assert.deepEqual(
      await dependencies('./share', '{ parseShareLink, formatShareLink }'),
      new Set(['@filecoin-project/unixfs/cid'])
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
  const imports = await dependencies(entry, names)
  for (const dep of excluded) {
    assert.deepEqual(
      [...imports].filter((path) => path === dep || path.startsWith(`${dep}/`)),
      []
    )
  }
})
