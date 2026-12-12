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

test('every subpath is published from dist', () => {
  assert.deepEqual(
    Object.keys(pkg.publishConfig.exports),
    Object.keys(pkg.exports)
  )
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
 * Walk every transitive static/dynamic import from `entry`, returning the set
 * of visited internal relative paths (from `src/`) and external specifiers.
 * When `runtimeOnly` is true, `import type` and `export type` statements are
 * ignored.
 */
async function collectImports(
  entry: string,
  runtimeOnly: boolean
): Promise<{ internal: Set<string>; external: Set<string> }> {
  const fs = process.getBuiltinModule(
    'node:fs/promises'
  ) as typeof import('node:fs/promises')
  const url = process.getBuiltinModule('node:url') as typeof import('node:url')
  const srcRoot = new URL('../src/', import.meta.url)
  const seen = new Set<string>()
  const internal = new Set<string>()
  const external = new Set<string>()
  const queue = [new URL(entry, srcRoot)]
  const specifier =
    /(?:(import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*)['"]([^'"]+)['"]/g
  while (queue.length > 0) {
    const file = queue.pop()
    if (!file || seen.has(file.href)) continue
    seen.add(file.href)
    if (file.href.startsWith(srcRoot.href)) {
      internal.add(file.href.slice(srcRoot.href.length))
    }
    const source = await fs.readFile(url.fileURLToPath(file), 'utf8')
    for (const match of source.matchAll(specifier)) {
      const isTypeOnly = match[2] != null
      if (runtimeOnly && isTypeOnly) continue
      const target = match[3] ?? ''
      if (target.startsWith('./') || target.startsWith('../')) {
        queue.push(new URL(target, file))
      } else {
        external.add(target)
      }
    }
  }
  return { internal, external }
}

const nodeTest = test.skipIf(
  typeof globalThis.process?.getBuiltinModule !== 'function'
)

nodeTest(
  './utils transitively imports no external or Node modules',
  async () => {
    const { internal, external } = await collectImports('./utils.ts', false)
    assert.deepEqual([...external], [])
    assert.ok(internal.size >= 4)
  }
)

nodeTest(
  'internal/bytes.ts transitively imports no external or Node modules',
  async () => {
    const { external } = await collectImports('./internal/bytes.ts', false)
    assert.deepEqual([...external], [])
  }
)

nodeTest(
  'share/access-key.ts has no runtime external dependencies',
  async () => {
    const { external } = await collectImports('./share/access-key.ts', true)
    assert.deepEqual([...external], [])
  }
)

nodeTest(
  'share/link.ts imports only @filecoin-project/unixfs/cid at runtime',
  async () => {
    const { external } = await collectImports('./share/link.ts', true)
    assert.deepEqual([...external], ['@filecoin-project/unixfs/cid'])
  }
)

nodeTest(
  'share/open.ts does not reach share creation, keys.ts, or grant.ts',
  async () => {
    const { internal, external } = await collectImports('./share/open.ts', true)
    for (const forbidden of [
      'share/create.ts',
      'keys.ts',
      'grant.ts',
      'group-key.ts',
      'internal/opened-grant.ts',
      'internal/grant-text.ts',
    ]) {
      assert.ok(
        !internal.has(forbidden),
        `share/open.ts should not import ${forbidden}`
      )
    }
    assert.ok(!external.has('filecoin-encryption-envelope'))
  }
)

nodeTest(
  'archive.ts does not reach envelope.ts, viem, keys.ts, or car/pack.ts',
  async () => {
    const { internal, external } = await collectImports('./archive.ts', true)
    for (const forbidden of [
      'envelope.ts',
      'envelope/encrypt.ts',
      'envelope/decrypt.ts',
      'car/pack.ts',
      'car/unpack.ts',
      'keys.ts',
      'grant.ts',
      'group-key.ts',
      'share.ts',
    ]) {
      assert.ok(
        !internal.has(forbidden),
        `archive.ts should not import ${forbidden}`
      )
    }
    assert.ok(!external.has('viem'))
    assert.ok(!external.has('viem/accounts'))
    assert.ok(!external.has('@filecoin-project/unixfs/importer'))
  }
)

nodeTest(
  'car/index.ts does not import FEE or viem, and car/layout + car/unpack skip Keysmith',
  async () => {
    const carGraph = await collectImports('./car/index.ts', true)
    assert.ok(!carGraph.external.has('filecoin-encryption-envelope'))
    assert.ok(!carGraph.external.has('viem'))
    assert.ok(!carGraph.external.has('viem/accounts'))

    for (const entry of ['./car/layout.ts', './car/unpack.ts']) {
      const graph = await collectImports(entry, true)
      assert.ok(
        !graph.external.has('@filoz/keysmith'),
        `${entry} should not import @filoz/keysmith`
      )
      assert.ok(
        !graph.external.has('@filecoin-project/unixfs/importer'),
        `${entry} should not import unixfs importer`
      )
    }
  }
)

nodeTest(
  'envelope/header.ts does not reach viem, car/, or keys.ts',
  async () => {
    const { internal, external } = await collectImports(
      './envelope/header.ts',
      true
    )
    assert.ok(!external.has('viem'))
    assert.ok(!external.has('viem/accounts'))
    for (const file of internal) {
      assert.ok(!file.startsWith('car/'), `envelope/header.ts imports ${file}`)
    }
    assert.ok(!internal.has('keys.ts'))
  }
)

nodeTest(
  'internal/owner-key.ts does not reach Grant opening or session keys',
  async () => {
    const { internal, external } = await collectImports(
      './internal/owner-key.ts',
      true
    )
    for (const forbidden of [
      'grant.ts',
      'keys.ts',
      'internal/opened-grant.ts',
      'internal/grant-text.ts',
    ]) {
      assert.ok(
        !internal.has(forbidden),
        `internal/owner-key.ts should not import ${forbidden}`
      )
    }
    assert.ok(!external.has('viem/accounts'))
  }
)
