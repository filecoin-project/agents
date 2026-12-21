import assert from 'node:assert/strict'
import fsPromises, {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import type { UnpackSink, UnpackTree } from '@filecoin-project/encryption/car'
import {
  credentialKeyResolver,
  decryptToSink,
  type SessionCredentials,
} from '@filecoin-project/encryption/envelope'
import {
  issueGrant,
  keyAgreementParams,
  openGrant,
} from '@filecoin-project/encryption/grant'
import { encryptedDataSetMetadata } from '@filecoin-project/encryption/group-key'
import { SIZE_CONSTANTS } from '@filoz/synapse-core/utils'
import { isCliError } from 'clipact'
import { assertContract, invoke } from 'clipact/testing'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { grantForPut } from '../src/auth/grants.ts'
import { DEFAULT_SCOPES } from '../src/auth/scopes.ts'
import { cli } from '../src/cli.ts'
import { putNextSteps } from '../src/handlers/put.ts'
import { listOperations } from '../src/state/operations.ts'
import {
  inspectEncrypted,
  MAX_ENCRYPTED_BYTES,
  planEncrypted,
  stageEncrypted,
} from '../src/storage/encrypt.ts'
import {
  CAR_DATA_SET_METADATA,
  estimateEncryptedPut,
  type JobContext,
  type PutResult,
  runOperation,
  startEncryptedPut,
} from '../src/storage/jobs.ts'
import { extractCar } from './dfs-car.ts'
import { context, fakeBackend } from './fake-backend.ts'
import { openConfig, POSIX_ONLY, tempDir } from './helpers.ts'
import { approve, OWNER, OWNER_KEY, useRegistry } from './registry.ts'

const env = useRegistry()

/** Calibration's chain id. */
const CALIBRATION = 314159
const GROUP_KEY: Hex = '0x02ca08cf7e0222c8432adc159232b7eb'
const NOW = Math.floor(Date.now() / 1000)

/** A Grant for `sessionKey`, issued as the console issues it. */
async function makeGrant(
  sessionKey: Hex,
  options: { group?: string; expires?: number } = {}
): Promise<string> {
  const expires = options.expires ?? NOW + 30 * 86_400
  return issueGrant({
    owner: privateKeyToAccount(OWNER_KEY),
    groupKeyId: GROUP_KEY,
    chainId: CALIBRATION,
    bearer: privateKeyToAccount(sessionKey).address,
    ...(await keyAgreementParams(sessionKey)),
    group: options.group,
    expires,
    now: Math.min(NOW, expires - 3600),
  })
}

/** Session credentials for the encryption package, holding `grants`. */
function session(sessionKey: Hex, grants: string[]): SessionCredentials {
  return {
    sessionKey,
    walletAddress: OWNER,
    chainId: CALIBRATION,
    groupKeyId: GROUP_KEY,
    grants,
  }
}

/** A session key and credentials that hold one Grant. */
async function holder(group?: string) {
  const sessionKey = generatePrivateKey()
  const grant = await makeGrant(sessionKey, group == null ? {} : { group })
  return session(sessionKey, [grant])
}

/** Every row of `state.db`, as one string to search for leaks. */
function dump(ctx: JobContext): string {
  return JSON.stringify([
    ctx.db.prepare('SELECT * FROM operations').all(),
    ctx.db.prepare('SELECT * FROM resources').all(),
  ])
}

/** Assert `text` holds none of `secrets`. */
function assertHidden(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `leaked ${secret}`)
  }
}

/** A folder with a nested file and a hidden one, and what must stay private. */
async function secretFolder() {
  const parent = await tempDir()
  const root = join(parent, 'secret-plans')
  await mkdir(join(root, 'nested'), { recursive: true })
  await writeFile(join(root, 'alpha-notes.txt'), 'alpha '.repeat(1000))
  await writeFile(join(root, 'nested', 'beta-diagram.bin'), 'b'.repeat(70_000))
  await writeFile(join(root, '.env-hidden'), 'TOKEN=1')
  const plan = await planEncrypted(
    await inspectEncrypted(root),
    undefined,
    'calibration'
  )
  return {
    root,
    secrets: [
      'secret-plans',
      'alpha-notes',
      'beta-diagram',
      'nested',
      '.env-hidden',
      parent,
      plan.root.toString(),
      plan.entryCid.toString(),
    ],
  }
}

/** A sink that keeps an unpacked tree in memory. */
function memorySink() {
  const sink = {
    tree: undefined as UnpackTree | undefined,
    files: new Map<string, Uint8Array>(),
    begin(tree: UnpackTree) {
      sink.tree = tree
      for (const f of tree.files) sink.files.set(f.path, new Uint8Array(f.size))
    },
    write(path: string, offset: number, bytes: Uint8Array) {
      sink.files.get(path)?.set(bytes, offset)
    },
  } satisfies UnpackSink & Record<string, unknown>
  return sink
}

/**
 * Decrypt the outer CAR a put uploaded: extract `encrypted.fee` as `get`
 * would, then decrypt and unpack it with the session's Grant.
 */
async function decryptUpload(
  car: Uint8Array,
  rootCid: string,
  credentials: SessionCredentials
) {
  const dir = await tempDir()
  await writeFile(join(dir, 'outer.car'), car)
  await extractCar(join(dir, 'outer.car'), rootCid, join(dir, 'envelope'))
  const envelope = await readFile(join(dir, 'envelope'))
  const sink = memorySink()
  await decryptToSink(
    [new Uint8Array(envelope)],
    credentialKeyResolver({ session: credentials }),
    sink
  )
  return sink
}

/** Run an encrypted put of `path` in `ctx`. */
async function encryptedPut(
  ctx: JobContext,
  credentials: SessionCredentials,
  path: string,
  options: { name?: string; group?: string; includeHidden?: boolean } = {}
): Promise<PutResult> {
  const info = await openGrant(credentials.grants[0] as string, {
    sessionKey: credentials.sessionKey,
    walletAddress: credentials.walletAddress,
    chainId: credentials.chainId,
    groupKeyId: credentials.groupKeyId,
  })
  return startEncryptedPut(ctx, {
    path,
    credentials,
    dataSetMetadata: encryptedDataSetMetadata(
      { owner: info.owner, groupKeyId: info.groupKeyId },
      info.commitment
    ),
    network: 'calibration',
    ...options,
  })
}

/** The context's operations. */
function operations(ctx: JobContext) {
  return listOperations(ctx.db, {
    chainId: ctx.chainId,
    payer: ctx.payer,
    limit: 100,
  }).items
}

describe('put --encrypt', () => {
  test('encrypts a folder that decrypts with the Grant, and saves, reports, and publishes no plaintext name or CID', async () => {
    const credentials = await holder()
    const { root, secrets } = await secretFolder()
    const { backend, calls } = fakeBackend({
      secondaryProviders: [8n],
      keepBodies: true,
    })
    const ctx = await context(backend)
    const progress: string[] = []
    ctx.progress = (event) => progress.push(JSON.stringify(event))
    const atStart: string[] = []
    ctx.onOperation = () => atStart.push(dump(ctx))

    const result = await encryptedPut(ctx, credentials, root)

    const { resource, urls } = result
    assert.equal(resource.encrypted, true)
    assert.equal(resource.name, 'encrypted.fee')
    assert.equal(resource.kind, 'folder')
    assert.equal(resource.url, undefined)
    assert.equal(resource.group, undefined)
    assert.equal(urls.browser, undefined)
    assert.match(urls.piece, /\/get\/bafkzcib/)
    assert.equal(resource.copies.length, 2)

    // Both copies go to encrypted data sets, and the piece shows only the
    // public name and the encrypted root.
    for (const metadata of calls.select) {
      assert.deepEqual(Object.keys(metadata as object).sort(), [
        'foc/enc',
        'foc/gkid',
        'foc/kc',
        'source',
        'withIPFSIndexing',
      ])
      assert.equal((metadata as Record<string, string>)['foc/gkid'], GROUP_KEY)
      assert.equal(
        (metadata as Record<string, string>).source,
        CAR_DATA_SET_METADATA.source
      )
    }
    assert.ok(calls.select.length >= 1)
    // One commit for each copy.
    assert.equal(calls.pieceMetadata.length, 2)
    for (const pieceMetadata of calls.pieceMetadata) {
      assert.deepEqual(pieceMetadata, {
        name: 'encrypted.fee',
        ipfsRootCID: resource.rootCid,
      })
    }
    for (const commit of calls.commits) {
      if (commit.kind === 'createDataSetAndAddPieces') {
        assert.equal(commit.metadata?.['foc/enc'], '1')
      }
    }

    const [car] = calls.bodies
    assert.ok(car)
    const sink = await decryptUpload(car, resource.rootCid ?? '', credentials)
    assert.equal(sink.tree?.name, 'secret-plans')
    assert.deepEqual([...sink.files.keys()].sort(), [
      'secret-plans/alpha-notes.txt',
      'secret-plans/nested/beta-diagram.bin',
    ])
    assert.equal(
      Buffer.from(
        sink.files.get('secret-plans/alpha-notes.txt') ?? []
      ).toString(),
      'alpha '.repeat(1000)
    )

    assertHidden(atStart.join(''), secrets)
    assertHidden(dump(ctx), secrets)
    assertHidden(JSON.stringify(result), secrets)
    assertHidden(progress.join(''), secrets)
    const [op] = operations(ctx)
    assert.equal(op?.input.sourcePath, undefined)
    assert.equal(op?.input.encrypted, true)
    // The staged file goes once the put completes.
    await assert.rejects(stat(ctx.stagingDir(op?.id ?? '')))
  })

  test('--include-hidden packs dotfiles, and --name is the public name only', async () => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend, calls } = fakeBackend({ keepBodies: true })
    const ctx = await context(backend)
    const result = await encryptedPut(ctx, credentials, root, {
      name: 'docs',
      includeHidden: true,
    })
    assert.equal(result.resource.name, 'docs')
    assert.deepEqual(calls.pieceMetadata, [
      { name: 'docs', ipfsRootCID: result.resource.rootCid },
    ])
    const sink = await decryptUpload(
      calls.bodies[0] as Uint8Array,
      result.resource.rootCid ?? '',
      credentials
    )
    // The wrapper keeps the folder's own name, never --name.
    assert.equal(sink.tree?.name, 'secret-plans')
    assert.ok(sink.files.has('secret-plans/.env-hidden'))
  })

  test('encrypts a single file, and takes . and .. by their real names', async () => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend, calls } = fakeBackend({ keepBodies: true })
    const ctx = await context(backend)

    const file = await encryptedPut(
      ctx,
      credentials,
      join(root, 'alpha-notes.txt')
    )
    assert.equal(file.resource.kind, 'file')
    const one = await decryptUpload(
      calls.bodies[0] as Uint8Array,
      file.resource.rootCid ?? '',
      credentials
    )
    assert.equal(one.tree?.kind, 'file')
    assert.equal(one.tree?.name, 'alpha-notes.txt')

    const cwd = process.cwd()
    process.chdir(join(root, 'nested'))
    try {
      const dot = await encryptedPut(ctx, credentials, '.')
      const dotDot = await encryptedPut(ctx, credentials, '..')
      const here = await decryptUpload(
        calls.bodies[1] as Uint8Array,
        dot.resource.rootCid ?? '',
        credentials
      )
      const up = await decryptUpload(
        calls.bodies[2] as Uint8Array,
        dotDot.resource.rootCid ?? '',
        credentials
      )
      assert.equal(here.tree?.name, 'nested')
      assert.equal(up.tree?.name, 'secret-plans')
    } finally {
      process.chdir(cwd)
    }
  })

  test('--group writes under the group, and a group Grant writes under its own group', async () => {
    const team = await holder('team')
    const { root } = await secretFolder()
    const { backend } = fakeBackend()
    const ctx = await context(backend)

    const nested = await encryptedPut(ctx, team, root, { group: 'team/notes' })
    assert.equal(nested.resource.group, 'team/notes')
    const own = await encryptedPut(ctx, team, root)
    assert.equal(own.resource.group, 'team')
    const rows = ctx.db
      .prepare('SELECT encryption_group FROM resources ORDER BY created_at')
      .all() as { encryption_group: string }[]
    assert.deepEqual(
      rows.map((row) => row.encryption_group),
      ['team/notes', 'team']
    )
  })

  test(
    'counts rejected entries by kind and names none, and refuses a bad input by kind only',
    POSIX_ONLY,
    async () => {
      const credentials = await holder()
      const parent = await tempDir()
      const root = join(parent, 'private-folder')
      await mkdir(root)
      await writeFile(join(root, 'target-file'), 'x')
      await symlink(join(root, 'target-file'), join(root, 'link-one'))
      await symlink(join(root, 'target-file'), join(root, 'link-two'))
      await writeFile(join(root, 'back\\slash'), 'x')
      const { backend } = fakeBackend()
      const ctx = await context(backend)

      await assert.rejects(encryptedPut(ctx, credentials, root), (error) => {
        assert.ok(isCliError(error))
        assert.equal(error.code, 'invalid_input')
        assert.equal(
          error.message,
          [
            "Can't encrypt this folder. 3 entries can't be uploaded:",
            '  2 symlinks (replace each with the file or folder it points to)',
            '  1 name containing "\\" (rename it)',
            'Names are hidden for encrypted uploads. To list them, run:',
            '  filecoin put <your folder> --dry-run    (without encryption)',
            'Nothing was uploaded.',
          ].join('\n')
        )
        assertHidden(JSON.stringify([error.message, error.details]), [
          'private-folder',
          'link-one',
          'link-two',
          'back\\slash',
          parent,
        ])
        return true
      })

      const link = join(parent, 'link-to-folder')
      await symlink(root, link)
      await assert.rejects(encryptedPut(ctx, credentials, link), {
        message:
          "Can't encrypt: the input is a symlink; pass the path it points to.",
      })
      const slashed = join(parent, 'bad\\name')
      await mkdir(slashed)
      await assert.rejects(encryptedPut(ctx, credentials, slashed), {
        message:
          'Can\'t encrypt: the folder name you passed contains "\\"; rename it.',
      })
      assert.deepEqual(operations(ctx), [])
    }
  )

  test('refuses input past 63.5 GiB before reading it, in both put and dry-run', async () => {
    assert.equal(MAX_ENCRYPTED_BYTES, SIZE_CONSTANTS.MAX_UPLOAD_SIZE)
    const credentials = await holder()
    const dir = await tempDir()
    const { backend, calls } = fakeBackend()
    const ctx = await context(backend)
    // Both sizes pass `MAX_ENCRYPTED_BYTES` once `wrapOverhead` is added: the
    // first fits in a raw piece alone, and the second passes the piece limit.
    for (const bytes of [MAX_ENCRYPTED_BYTES, MAX_ENCRYPTED_BYTES + 1]) {
      const big = join(dir, `huge-${bytes}.bin`)
      await writeFile(big, '')
      await truncate(big, bytes)
      for (const attempt of [
        () => encryptedPut(ctx, credentials, big),
        () => estimateEncryptedPut({ path: big, network: 'calibration' }),
      ]) {
        await assert.rejects(attempt, (error) => {
          assert.ok(isCliError(error))
          assert.equal(error.code, 'invalid_input')
          assert.match(
            error.message,
            new RegExp(`more than the ${MAX_ENCRYPTED_BYTES} bytes`)
          )
          assert.ok(!error.message.includes('huge-'))
          return true
        })
      }
      await rm(big, { force: true })
    }
    // A missing file with size at the cap fails with `invalid_input` (not
    // `source_changed` / `ENOENT`), proving planning never opens the stream.
    const missingAtCap = {
      root: join(dir, 'does-not-exist-cap.bin'),
      kind: 'file' as const,
      input: {
        type: 'file' as const,
        name: 'does-not-exist-cap.bin',
        size: MAX_ENCRYPTED_BYTES,
      },
      files: 1,
    }
    await assert.rejects(
      planEncrypted(missingAtCap, undefined, 'calibration'),
      (error) => {
        assert.ok(isCliError(error))
        assert.equal(error.code, 'invalid_input')
        assert.match(
          error.message,
          new RegExp(`more than the ${MAX_ENCRYPTED_BYTES} bytes`)
        )
        return true
      }
    )
    assert.equal(calls.upload, 0)
    assert.deepEqual(operations(ctx), [])
  })

  test('checks funds before staging encrypted.fee so unfunded puts leave nothing on disk', async () => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend, calls } = fakeBackend({ unfunded: true })
    const ctx = await context(backend)
    await assert.rejects(encryptedPut(ctx, credentials, root), (error) => {
      assert.ok(isCliError(error))
      assert.equal(error.code, 'insufficient_funds')
      return true
    })
    assert.equal(calls.upload, 0)
    assert.deepEqual(operations(ctx), [])
    const staging = join(ctx.stagingDir('x'), '..')
    assert.deepEqual(await readdir(staging).catch(() => []), [])
  })

  test('removes staged encrypted.fee when saving the operation fails', async () => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend } = fakeBackend()
    const ctx = await context(backend)
    ctx.db.exec('PRAGMA query_only = ON')
    await assert.rejects(encryptedPut(ctx, credentials, root), /readonly/i)
    assert.deepEqual(operations(ctx), [])
    const staging = join(ctx.stagingDir('x'), '..')
    assert.deepEqual(await readdir(staging).catch(() => []), [])
  })

  test('stops outer CAR packing immediately when aborted, without reaching placement', async () => {
    const credentials = await holder()
    const dir = await tempDir()
    const file = join(dir, 'cancel-pack.bin')
    // 4 MiB so packing reads multiple 1 MiB chunks.
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024, 7))
    const { backend, calls } = fakeBackend()
    const ctx = await context(backend)
    const controller = new AbortController()
    ctx.signal = controller.signal
    ctx.progress = (event) => {
      if (event.phase === 'packing') controller.abort(new Error('cancelled'))
    }
    await assert.rejects(encryptedPut(ctx, credentials, file), {
      message: 'cancelled',
    })
    // Pre-staging quote ran once; runPut must not call selectPlacement again after abort.
    assert.equal(calls.select.length, 1)
    assert.equal(calls.upload, 0)
    const [op] = operations(ctx)
    assert.equal(op?.executionStatus, 'failed')
    assert.equal(op?.error, 'Interrupted')
    // Staged file stays so the interrupted operation can resume.
    assert.ok(
      (await stat(join(ctx.stagingDir(op?.id ?? ''), 'encrypted.fee'))).isFile()
    )
  })

  test('maps staging filesystem errors to invalid_input, preserving write ENOSPC and cleaning staging', async ({
    onTestFinished,
  }) => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend } = fakeBackend()
    const ctx = await context(backend)
    const realOpen = fsPromises.open
    onTestFinished(() => {
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    })

    // 1. statfs EIO -> invalid_input, never source_changed.
    vi.spyOn(fsPromises, 'statfs').mockImplementation(() =>
      Promise.reject(Object.assign(new Error('io error'), { code: 'EIO' }))
    )
    syncBuiltinESMExports()
    await assert.rejects(encryptedPut(ctx, credentials, root), (error) => {
      assert.ok(isCliError(error))
      assert.equal(error.code, 'invalid_input')
      assert.match(error.message, /EIO/)
      return true
    })

    // 2. write ENOSPC followed by close EDQUOT -> keeps the ENOSPC invalid_input.
    vi.restoreAllMocks()
    vi.spyOn(fsPromises, 'open').mockImplementation(
      async (path, flags, mode) => {
        const handle = await realOpen(path, flags, mode)
        if (flags === 'wx') {
          const realClose = handle.close.bind(handle)
          handle.write = (() =>
            Promise.reject(
              Object.assign(new Error('no space'), { code: 'ENOSPC' })
            )) as typeof handle.write
          handle.close = (async () => {
            await realClose()
            throw Object.assign(new Error('quota exceeded'), { code: 'EDQUOT' })
          }) as typeof handle.close
        }
        return handle
      }
    )
    syncBuiltinESMExports()
    await assert.rejects(encryptedPut(ctx, credentials, root), (error) => {
      assert.ok(isCliError(error))
      assert.equal(error.code, 'invalid_input')
      assert.match(error.message, /Not enough free disk space/)
      assert.match(error.message, /ENOSPC/)
      return true
    })
    assert.deepEqual(operations(ctx), [])
    const staging = join(ctx.stagingDir('x'), '..')
    assert.deepEqual(await readdir(staging).catch(() => []), [])
  })

  test('checks free disk space before it encrypts, and saves nothing when short', async ({
    onTestFinished,
  }) => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend } = fakeBackend()
    const ctx = await context(backend)
    const real = fsPromises.statfs
    onTestFinished(() => {
      vi.restoreAllMocks()
      syncBuiltinESMExports()
    })
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (path) => ({
      ...(await real(path)),
      bavail: 0,
    }))
    syncBuiltinESMExports()
    await assert.rejects(encryptedPut(ctx, credentials, root), (error) => {
      assert.ok(isCliError(error))
      assert.equal(error.code, 'invalid_input')
      assert.match(error.message, /Not enough free disk space/)
      return true
    })
    assert.deepEqual(operations(ctx), [])
    const staging = join(ctx.stagingDir('x'), '..')
    assert.deepEqual(await readdir(staging).catch(() => []), [])
  })

  test('a resume uploads the staged encrypted.fee again, with the same PieceCID', async () => {
    const credentials = await holder()
    const { root, secrets } = await secretFolder()
    const { backend, calls } = fakeBackend({ failUploadOnce: true })
    const ctx = await context(backend)
    await assert.rejects(encryptedPut(ctx, credentials, root), {
      code: 'operation_failed',
    })
    const [op] = operations(ctx)
    assert.ok(op)
    assert.equal(op.executionStatus, 'failed')
    const staged = join(ctx.stagingDir(op.id), 'encrypted.fee')
    assert.equal((await stat(staged)).mode & 0o777, 0o600)
    assertHidden(dump(ctx), secrets)

    // The input can go: the resume never reads it.
    await rm(root, { recursive: true })
    const result = (await runOperation(ctx, op.id)) as PutResult
    assert.equal(result.state, 'ready')
    assert.equal(calls.streamed.length, 2)
    assert.equal(calls.streamed[0], calls.streamed[1])
    assert.equal(result.resource.pieceCid, calls.streamed[0])
    assertHidden(dump(ctx), secrets)
  })

  test('a resume whose staged encrypted.fee is gone fails with staging_missing', async () => {
    const credentials = await holder()
    const { root } = await secretFolder()
    const { backend } = fakeBackend({ failUploadOnce: true })
    const ctx = await context(backend)
    await assert.rejects(encryptedPut(ctx, credentials, root))
    const [op] = operations(ctx)
    assert.ok(op)
    await rm(ctx.stagingDir(op.id), { recursive: true })
    await assert.rejects(runOperation(ctx, op.id), (error) => {
      assert.ok(isCliError(error))
      assert.equal(error.code, 'staging_missing')
      assert.deepEqual(error.details, { operationId: op.id })
      return true
    })
  })
})

describe('the Grant put --encrypt writes with', () => {
  /** An app whose session holds `grants` in FILECOIN_GRANT, or none. */
  async function app(sessionKey: Hex, grant?: string) {
    return createApp({
      config: openConfig(await tempDir()),
      dir: await tempDir(),
      rpcUrl: 'http://127.0.0.1:1',
      sessionKey,
      rootAddress: OWNER,
      ...(grant == null ? {} : { grant: [grant] }),
    })
  }

  const credentials = (privateKey: Hex, source: 'env' | 'config' = 'env') => ({
    privateKey,
    rootAddress: OWNER,
    source,
  })

  /** The `grant_required` refusal of `grantForPut`. */
  async function refusal(
    sessionKey: Hex,
    grant?: string,
    group?: string,
    source: 'env' | 'config' = 'env'
  ) {
    try {
      await grantForPut(
        await app(sessionKey, grant),
        credentials(sessionKey, source),
        group
      )
    } catch (error) {
      assert.ok(isCliError(error))
      return error
    }
    assert.fail('grantForPut did not refuse')
  }

  test('fails fast without a Grant, with a user step to request one', async () => {
    const sessionKey = generatePrivateKey()
    const error = await refusal(sessionKey, undefined, undefined, 'config')
    assert.equal(error.code, 'grant_required')
    assert.deepEqual(error.details, { reason: 'no-grant' })
    assert.deepEqual(
      error.next?.map((step) => [step.by, step.command]),
      [['user', 'filecoin grants request --network calibration']]
    )
  })

  test('a FILECOIN_SESSION_KEY without a Grant gets a step to set FILECOIN_GRANT, not to log in', async () => {
    const sessionKey = generatePrivateKey()
    const error = await refusal(sessionKey, undefined, 'team')
    assert.equal(error.code, 'grant_required')
    assert.deepEqual(error.details, { reason: 'no-grant' })
    assert.equal(error.next?.length, 1)
    assert.equal(error.next?.[0]?.by, 'user')
    assert.equal(error.next?.[0]?.command, undefined)
    assert.match(error.next?.[0]?.description ?? '', /FILECOIN_GRANT/)
    assert.match(error.next?.[0]?.description ?? '', /group team/)
  })

  test('reports expired Grants (including next to refused ones), missing group coverage, and ambiguous groups', async () => {
    const sessionKey = generatePrivateKey()
    const expired = await makeGrant(sessionKey, { expires: NOW - 60 })
    const other = await makeGrant(generatePrivateKey())
    const old = await refusal(sessionKey, `${other},${expired}`)
    assert.equal(old.code, 'grant_required')
    assert.deepEqual(old.details, { reason: 'expired' })
    assert.match(old.next?.[0]?.description ?? '', /FILECOIN_GRANT/)

    const team = await makeGrant(sessionKey, { group: 'team' })
    const outside = await refusal(sessionKey, team, 'other')
    assert.deepEqual(outside.details, { reason: 'no-grant-for-group' })

    const ops = await makeGrant(sessionKey, { group: 'ops' })
    const both = await refusal(sessionKey, `${team},${ops}`)
    assert.deepEqual(both.details, {
      reason: 'ambiguous-group',
      groups: ['ops', 'team'],
    })
  })

  test('picks the group a Grant covers, and the data set metadata of its group key', async () => {
    const sessionKey = generatePrivateKey()
    const team = await makeGrant(sessionKey, { group: 'team' })
    const picked = await grantForPut(
      await app(sessionKey, team),
      credentials(sessionKey),
      'team/notes'
    )
    assert.equal(picked.group, 'team/notes')
    assert.equal(picked.dataSetMetadata['foc/enc'], '1')
    assert.equal(picked.dataSetMetadata['foc/gkid'], GROUP_KEY)
    const own = await grantForPut(
      await app(sessionKey, team),
      credentials(sessionKey),
      undefined
    )
    assert.equal(own.group, 'team')
  })
})

describe('filecoin put --encrypt', () => {
  /** Run `filecoin put` and return its checked JSON result and stdout. */
  async function put(args: string[], extra: Record<string, string> = {}) {
    const run = await invoke(cli, ['put', ...args, '--json'], {
      env: { ...env, ...extra },
    })
    return {
      result: assertContract(run) as {
        data?: { estimate?: Record<string, unknown> }
        error?: { code: string; details?: unknown }
        next?: { by: string; command?: string }[]
      },
      stdout: run.stdout,
    }
  }

  test('refuses --raw', async () => {
    const { root } = await secretFolder()
    const file = join(root, 'alpha-notes.txt')
    const { result } = await put([file, '--encrypt', '--raw'])
    assert.equal(result.error?.code, 'invalid_input')
    const grouped = await put([file, '--group', 'a', '--raw'])
    assert.equal(grouped.result.error?.code, 'invalid_input')
  })

  test('--dry-run plans without a session, and prints no plaintext name or CID', async () => {
    const { root, secrets } = await secretFolder()
    const { result, stdout } = await put([root, '--group', 'team', '--dry-run'])
    const estimate = result.data?.estimate
    assert.equal(estimate?.authorization, 'login_required')
    assert.equal(estimate?.encrypted, true)
    assert.equal(estimate?.group, 'team')
    assert.equal(estimate?.name, 'encrypted.fee')
    assert.equal(estimate?.rootCid, undefined)
    assert.equal(estimate?.files, 2)
    assertHidden(stdout, secrets)
    assert.deepEqual(
      await readdir(join(env.FILECOIN_CONFIG_DIR as string)).then(
        (names) => names.filter((name) => name === 'staging'),
        () => []
      ),
      []
    )
  })

  test('fails fast with grant_required for an approved session without a Grant', async () => {
    const sessionKey = generatePrivateKey()
    approve(privateKeyToAccount(sessionKey).address, DEFAULT_SCOPES)
    const { root } = await secretFolder()
    const { result } = await put([root, '--group', 'team'], {
      FILECOIN_SESSION_KEY: sessionKey,
      FILECOIN_ROOT_ADDRESS: OWNER,
    })
    assert.equal(
      result.error?.code,
      'grant_required',
      JSON.stringify(result.error)
    )
    // FILECOIN_SESSION_KEY can't log in, so the step is to set FILECOIN_GRANT.
    assert.deepEqual(
      result.next?.map((step) => [step.by, step.command]),
      [['user', undefined]]
    )

    const dry = await put([root, '--encrypt', '--dry-run'], {
      FILECOIN_SESSION_KEY: sessionKey,
      FILECOIN_ROOT_ADDRESS: OWNER,
    })
    assert.equal(dry.result.data?.estimate?.authorization, 'grant_required')
  })

  test('an expired FILECOIN_GRANT fails with grant_required, and --dry-run still estimates', async () => {
    const sessionKey = generatePrivateKey()
    approve(privateKeyToAccount(sessionKey).address, DEFAULT_SCOPES)
    const expired = await makeGrant(sessionKey, { expires: NOW - 60 })
    const { root } = await secretFolder()
    const extra = {
      FILECOIN_SESSION_KEY: sessionKey,
      FILECOIN_ROOT_ADDRESS: OWNER,
      FILECOIN_GRANT: expired,
    }
    const { result } = await put([root, '--encrypt'], extra)
    assert.equal(result.error?.code, 'grant_required')
    assert.deepEqual(result.error?.details, { reason: 'expired' })
    const dry = await put([root, '--encrypt', '--dry-run'], extra)
    assert.equal(dry.result.data?.estimate?.authorization, 'grant_required')
  })

  test('accepts --grant as a CLI flag (repeatable), falls back to FILECOIN_GRANT, and prefers --grant over env', async () => {
    const sessionKey = generatePrivateKey()
    approve(privateKeyToAccount(sessionKey).address, DEFAULT_SCOPES)
    const team = await makeGrant(sessionKey, { group: 'team' })
    const ops = await makeGrant(sessionKey, { group: 'ops' })
    const expired = await makeGrant(sessionKey, { expires: NOW - 60 })
    const { root } = await secretFolder()
    const creds = {
      FILECOIN_SESSION_KEY: sessionKey,
      FILECOIN_ROOT_ADDRESS: OWNER,
    }
    // Repeated --grant flags expose both groups -> ambiguous-group without --group.
    const multiFlag = await put(
      [root, '--encrypt', '--grant', team, '--grant', ops],
      creds
    )
    assert.equal(multiFlag.result.error?.code, 'grant_required')
    assert.deepEqual(multiFlag.result.error?.details, {
      reason: 'ambiguous-group',
      groups: ['ops', 'team'],
    })
    // FILECOIN_GRANT env fallback exposes the same groups.
    const multiEnv = await put([root, '--encrypt'], {
      ...creds,
      FILECOIN_GRANT: `${team},${ops}`,
    })
    assert.equal(multiEnv.result.error?.code, 'grant_required')
    assert.deepEqual(multiEnv.result.error?.details, {
      reason: 'ambiguous-group',
      groups: ['ops', 'team'],
    })
    // --grant overrides an expired FILECOIN_GRANT (reports no-grant-for-group for team, not expired).
    const override = await put([root, '--group', 'other', '--grant', team], {
      ...creds,
      FILECOIN_GRANT: expired,
    })
    assert.equal(override.result.error?.code, 'grant_required')
    assert.deepEqual(override.result.error?.details, {
      reason: 'no-grant-for-group',
    })
  })

  test('putNextSteps includes share for encrypted puts only', () => {
    assert.deepEqual(
      putNextSteps({ ref: 'res_abc', encrypted: true }, 'config').map(
        (s) => s.command
      ),
      [
        'filecoin get res_abc',
        'filecoin share res_abc',
        'filecoin inspect res_abc --check',
      ]
    )
    assert.deepEqual(
      putNextSteps({ ref: 'res_abc', encrypted: false }).map((s) => s.command),
      ['filecoin get res_abc', 'filecoin inspect res_abc --check']
    )
  })
})

describe('staging an encrypted put', () => {
  test('a cancelled command stops planning before it reads the input', async () => {
    const { root } = await secretFolder()
    const source = await inspectEncrypted(root, {})
    const stop = new AbortController()
    stop.abort()
    await assert.rejects(
      planEncrypted(source, undefined, 'calibration', { signal: stop.signal }),
      { name: 'AbortError' }
    )
  })

  test('planOuter surfaces its own invalid_input error and removes the staging directory when maxSize is exceeded', async () => {
    const credentials = await holder()
    const dir = await tempDir()
    const file = join(dir, 'payload.bin')
    await writeFile(file, new Uint8Array(2 * 1024 * 1024 + 123).fill(7))
    const source = await inspectEncrypted(file, {})
    const plan = await planEncrypted(source, undefined, 'calibration')
    const staging = join(dir, 'stage-oversized')

    await assert.rejects(
      stageEncrypted({
        source,
        plan,
        dir: staging,
        credentials,
        dataSets: [],
        group: undefined,
        network: 'calibration',
        planOuter: { maxSize: 1024 },
      }),
      (error) => {
        assert.ok(isCliError(error))
        assert.equal(error.code, 'invalid_input')
        assert.match(error.message, /larger than 1024 bytes/)
        return true
      }
    )
    await assert.rejects(stat(staging), { code: 'ENOENT' })
  })
})
