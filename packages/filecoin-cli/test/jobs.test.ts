import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SIZE_CONSTANTS } from '@filoz/synapse-core/utils'
import { CliError } from 'clipact'
import { test } from 'vitest'
import { invalidInput, operationError } from '../src/errors.ts'
import {
  createOperation,
  getOperation,
  listOperations,
  type Operation,
} from '../src/state/operations.ts'
import { type Copy, getResource } from '../src/state/resources.ts'
import {
  CAR_DATA_SET_METADATA,
  estimatePut,
  type JobContext,
  type PutResult,
  RAW_DATA_SET_METADATA,
  runOperation,
  savedOutcome,
  startPut,
  startRemove,
} from '../src/storage/jobs.ts'
import { context, fakeBackend, PAYER, TX } from './fake-backend.ts'
import { POSIX_ONLY } from './helpers.ts'

/** Write a random file of `size` bytes under the context root. */
async function file(ctx: { root: string }, name: string, size: number) {
  const path = join(ctx.root, name)
  await writeFile(path, randomBytes(size))
  return path
}

/** Resume an operation that must be a put, and return its outcome. */
async function resumePut(ctx: JobContext, id: string): Promise<PutResult> {
  const result = await runOperation(ctx, id)
  assert.equal(result.state, 'ready')
  return result as PutResult
}

/** Delete a managed resource's copies, as `filecoin delete <ref>` does. */
function removeResource(ctx: JobContext, ref: string) {
  const resource = getResource(ctx.db, ref)
  return startRemove(ctx, {
    target: ref,
    copies: (resource?.copies ?? []).map((copy) => ({
      ...copy,
      resourceRef: ref,
    })),
  })
}

/** The only operation of a context's account. */
function onlyOperation(ctx: JobContext) {
  const { items } = listOperations(ctx.db, {
    chainId: ctx.chainId,
    payer: ctx.payer,
    limit: 2,
  })
  assert.equal(items.length, 1)
  return items[0] as NonNullable<(typeof items)[0]>
}

test('put --raw stores a file in a new data set and records the resource', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path, raw: true })
  assert.equal(result.state, 'ready')
  assert.equal(result.resource.kind, 'file')
  assert.equal(result.resource.name, 'report.pdf')
  assert.equal(result.resource.rootCid, undefined)
  assert.equal(result.resource.size, 4096)
  assert.deepEqual(result.resource.copies, [
    {
      providerId: '7',
      dataSetId: '100',
      pieceId: '5',
      serviceUrl: 'https://sp.example',
    },
  ])
  assert.deepEqual(result.urls, {
    piece: `https://api.example/get/${result.resource.pieceCid}?network=calibration`,
    browser: `https://api.example/get/${result.resource.pieceCid}?network=calibration&browser=true`,
  })
  assert.equal(result.resource.url, result.urls.browser)
  assert.deepEqual(calls.select, [RAW_DATA_SET_METADATA])
  // On-chain namespace: changing it orphans existing data sets.
  assert.deepEqual(RAW_DATA_SET_METADATA, { source: 'filecoin-cli' })
  assert.deepEqual(CAR_DATA_SET_METADATA, {
    source: 'filecoin-cli',
    withIPFSIndexing: '',
  })
  assert.equal(calls.submitted.length, 1)
  assert.deepEqual(ctx.started, [result.operationId])
  const op = getOperation(ctx.db, result.operationId)
  assert.equal(op?.executionStatus, 'completed')
  assert.equal(op?.phase, 'done')
  assert.equal(op?.pid, undefined)
})

/** Progress events of a put, recorded in order. */
function recordProgress(ctx: JobContext) {
  const events: {
    phase: string
    message: string
    data?: Record<string, unknown>
  }[] = []
  ctx.progress = (event) => events.push(event)
  return events
}

test('put --raw reports a file link with the provider hint once it is parked', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const events = recordProgress(ctx)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path, raw: true })
  const phases = events.map((event) => event.phase)
  assert.ok(phases.indexOf('link') > phases.indexOf('uploading'))
  assert.ok(phases.indexOf('link') < phases.indexOf('committing'))
  const link = events.find((event) => event.phase === 'link')
  assert.deepEqual(link?.data, {
    pieceCid: result.resource.pieceCid,
    urls: {
      piece: `${result.urls.piece}&provider=7`,
      browser: `${result.urls.browser}&provider=7`,
    },
  })
  assert.equal(link?.message, `${result.urls.browser}&provider=7`)
})

test('put stores a file as a CAR with its IPFS root CID by default', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const events = recordProgress(ctx)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path })
  assert.equal(result.resource.kind, 'file')
  const { rootCid } = result.resource
  assert.ok(rootCid?.startsWith('bafkrei'))
  assert.ok(result.resource.size > 4096)
  assert.deepEqual(result.urls, {
    piece: `https://api.example/get/${result.resource.pieceCid}?network=calibration`,
    browser: `https://api.example/get/${rootCid}?network=calibration&browser=true`,
  })
  assert.deepEqual(calls.select, [CAR_DATA_SET_METADATA])
  assert.deepEqual(calls.commits[0]?.pieces[0]?.metadata, {
    name: 'report.pdf',
    ipfsRootCID: rootCid,
  })
  const op = getOperation(ctx.db, result.operationId)
  assert.equal(op?.input.format, 'car')
  // The browser link needs the IPFS index, so it follows the commit.
  const phases = events.map((event) => event.phase)
  assert.ok(phases.indexOf('link') > phases.indexOf('committing'))
  await assert.rejects(stat(ctx.stagingDir(result.operationId)), {
    code: 'ENOENT',
  })
})

test('put --raw rejects a directory', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await assert.rejects(startPut(ctx, { path: dir, raw: true }), {
    code: 'invalid_input',
  })
  assert.equal(
    listOperations(ctx.db, { chainId: ctx.chainId, payer: ctx.payer, limit: 1 })
      .items.length,
    0
  )
})

test(
  'put and its dry run reject special files and backslash names',
  POSIX_ONLY,
  async () => {
    const { backend } = fakeBackend()
    const ctx = await context(backend)
    const dir = join(ctx.root, 'site')
    await mkdir(dir)
    await writeFile(join(dir, 'a\\b'), 'a')
    execFileSync('mkfifo', [join(dir, 'pipe')])

    const expected = {
      code: 'invalid_input',
      message: /2 entries .* First: a\\b has a backslash in its name\./,
    }
    await assert.rejects(estimatePut({ path: dir }), expected)
    await assert.rejects(startPut(ctx, { path: dir }), expected)
    assert.deepEqual(ctx.started, [])
  }
)

test(
  'put stores a single file with a backslash in its name',
  POSIX_ONLY,
  async () => {
    const { backend } = fakeBackend()
    const ctx = await context(backend)
    const path = await file(ctx, 'a\\b', 4096)

    assert.equal((await estimatePut({ path })).name, 'a\\b')
    const result = await startPut(ctx, { path })
    assert.equal(result.resource.name, 'a\\b')
  }
)

test('put reports a folder link once the commit is sent', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const events = recordProgress(ctx)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'index.html'), '<h1>hello world</h1>')

  const result = await startPut(ctx, { path: dir })
  const messages = events.map((event) => event.message)
  const link = events.findIndex((event) => event.phase === 'link')
  const waiting = messages.findIndex((m) =>
    m.startsWith('Waiting for confirmation of transaction 0x')
  )
  assert.ok(link > messages.indexOf('Creating data set and adding piece'))
  assert.ok(link < waiting)
  assert.equal(
    messages[waiting],
    `Waiting for confirmation of transaction ${events[waiting]?.data?.transactionHash}`
  )
  assert.deepEqual(events[link]?.data, {
    pieceCid: result.resource.pieceCid,
    urls: {
      piece: `${result.urls.piece}&provider=7`,
      browser: result.urls.browser,
    },
  })
})

test('put packs a directory, adds to an existing data set, and cleans staging', async () => {
  const { backend, calls } = fakeBackend({ existingDataSet: true })
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'index.html'), '<h1>hello world</h1>')

  const result = await startPut(ctx, { path: dir })
  assert.equal(result.resource.kind, 'folder')
  assert.ok(result.resource.rootCid)
  assert.deepEqual(result.urls, {
    piece: `https://api.example/get/${result.resource.pieceCid}?network=calibration`,
    browser: `https://api.example/get/${result.resource.rootCid}?network=calibration&browser=true`,
  })
  assert.equal(result.resource.url, result.urls.browser)
  assert.deepEqual(calls.select, [CAR_DATA_SET_METADATA])
  assert.equal(result.resource.copies[0]?.dataSetId, '42')
  await assert.rejects(stat(ctx.stagingDir(result.operationId)), {
    code: 'ENOENT',
  })
})

test('put errors carry the operation ID and a resume step, never retryable', async () => {
  const { backend } = fakeBackend({ failWaitOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)

  const error = await startPut(ctx, { path }).catch((e: unknown) => e)
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'operation_failed')
  assert.equal(error.retryable, false)
  const op = onlyOperation(ctx)
  assert.equal(
    (error.details as { operationId?: string } | undefined)?.operationId,
    op.id
  )
  assert.deepEqual(error.next?.at(-1), {
    by: 'agent',
    command: `filecoin operations resume ${op.id}`,
    description: 'Continue this operation with its saved input',
  })
  assert.equal(op.executionStatus, 'failed')
})

test('operation errors add the ID to details only for filecoin CLI codes', () => {
  const resume = 'filecoin operations resume op_1'
  const invalid = operationError(invalidInput('Too small.', 'path'), 'op_1')
  assert.deepEqual(invalid.details, [{ path: 'path', message: 'Too small.' }])
  assert.equal(invalid.next?.at(-1)?.command, resume)

  const down = operationError(
    new CliError({ code: 'service_unavailable', message: 'Down.' }),
    'op_1'
  )
  assert.equal(down.details, undefined)
  assert.equal(down.retryable, false)
  assert.equal(down.next?.at(-1)?.command, resume)

  const details = { fundingUrl: 'u', depositNeeded: '1', needsApproval: false }
  const funds = operationError(
    new CliError({ code: 'insufficient_funds', message: 'Fund.', details }),
    'op_1'
  )
  assert.deepEqual(funds.details, { ...details, operationId: 'op_1' })
})

test('resume after a dropped wait finds the landed commit without sending', async () => {
  const { backend, calls } = fakeBackend({ failWaitOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)
  await assert.rejects(startPut(ctx, { path }))
  const failed = onlyOperation(ctx)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.state, 'ready')
  assert.equal(calls.upload, 1)
  assert.equal(calls.sign, 1)
  assert.equal(calls.submitted.length, 1)
  assert.equal(calls.select.length, 1)
})

test('resume after a lost commit response does not commit twice (#1)', async () => {
  const { backend, calls } = fakeBackend()
  const submit = backend.submitCommit
  let lost = false
  backend.submitCommit = async (opts) => {
    const res = await submit(opts)
    if (!lost) {
      lost = true
      throw new Error('socket hang up')
    }
    return res
  }
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)
  await assert.rejects(startPut(ctx, { path }), { code: 'operation_failed' })
  const failed = onlyOperation(ctx)
  assert.equal(failed.checkpoint.transactionHash, undefined)
  assert.ok(failed.checkpoint.commit)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.resource.copies[0]?.dataSetId, '100')
  assert.equal(calls.sign, 1)
  assert.equal(calls.submitted.length, 1)
})

test('resume resends the same signature when the commit never landed (#1)', async () => {
  const { backend, calls } = fakeBackend({ failSubmitOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)
  await assert.rejects(startPut(ctx, { path }))
  const failed = onlyOperation(ctx)

  await runOperation(ctx, failed.id)
  assert.equal(calls.sign, 1)
  assert.equal(calls.submitted.length, 2)
  assert.equal(calls.submitted[0], calls.submitted[1])
})

test('a rejected commit is resent with the same signature on resume', async () => {
  const { backend, calls, landed } = fakeBackend()
  const wait = backend.waitForCommit
  let rejected = false
  backend.waitForCommit = (opts) => {
    if (!rejected) {
      rejected = true
      calls.wait++
      landed.delete(opts.commit.nonce)
      return Promise.reject(
        new CliError({ code: 'commit_rejected', message: 'failed' })
      )
    }
    return wait(opts)
  }
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)
  await assert.rejects(startPut(ctx, { path }), { code: 'commit_rejected' })
  const failed = onlyOperation(ctx)
  assert.equal(failed.checkpoint.transactionHash, undefined)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.state, 'ready')
  assert.equal(calls.sign, 1)
  assert.deepEqual(calls.submitted, ['0x01', '0x01'])
})

test('resuming an incomplete pre-0.8.0 operation fails cleanly', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)

  const noFormat = createOperation(ctx.db, {
    action: 'put',
    resourceRef: 'res_old_put',
    chainId: ctx.chainId,
    payer: ctx.payer,
    input: { sourcePath: path, name: 'data.bin', kind: 'file' },
  })
  await assert.rejects(runOperation(ctx, noFormat.id), {
    code: 'operation_failed',
    message: /older version of filecoin.*Run filecoin put again/,
  })

  const legacyCommitOp = createOperation(ctx.db, {
    action: 'put',
    resourceRef: 'res_old_commit',
    chainId: ctx.chainId,
    payer: ctx.payer,
    input: { sourcePath: path, name: 'data.bin', kind: 'file', format: 'car' },
    checkpoint: {
      pieceCid: 'bafkzcib123',
      size: 2048,
      providerId: '7',
      serviceURL: 'https://sp.example',
      payee: '0x0000000000000000000000000000000000000007',
      stored: true,
    },
  })
  // Inject a pre-0.8.0 commit without `kind`.
  ctx.db.prepare('UPDATE operations SET checkpoint = ? WHERE id = ?').run(
    JSON.stringify({
      ...legacyCommitOp.checkpoint,
      commit: { created: true, nonce: '1', extraData: '0x01' },
    }),
    legacyCommitOp.id
  )
  await assert.rejects(runOperation(ctx, legacyCommitOp.id), {
    code: 'operation_failed',
    message: /older version of filecoin.*Run filecoin put again/,
  })

  const oldDelete = createOperation(ctx.db, {
    action: 'delete',
    resourceRef: 'res_old_del',
    chainId: ctx.chainId,
    payer: ctx.payer,
    input: {},
    checkpoint: {
      providerId: '7',
      serviceURL: 'https://sp.example',
      dataSetId: '100',
      pieceId: '5',
    },
  })
  await assert.rejects(runOperation(ctx, oldDelete.id), {
    code: 'operation_failed',
    message: /older version of filecoin.*Run filecoin delete again/,
  })
})

test('resume of a completed operation returns its saved outcome (#4)', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })

  const again = await runOperation(ctx, put.operationId)
  assert.deepEqual(again, put)
  assert.equal(calls.submitted.length, 1)
  assert.equal(calls.upload, 1)
})

test('put stops with insufficient_funds, a funding step, and the operation', async () => {
  const { backend, calls } = fakeBackend({ unfunded: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const error = await startPut(ctx, { path }).catch((e: unknown) => e)
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'insufficient_funds')
  assert.deepEqual(
    error.next?.map((step) => step.by),
    ['user', 'agent']
  )
  const failed = onlyOperation(ctx)
  assert.equal(
    (error.details as { operationId?: string } | undefined)?.operationId,
    failed.id
  )
  assert.equal(failed.checkpoint.providerId, undefined)
  assert.equal(failed.checkpoint.secondary, undefined)
  assert.equal(calls.upload, 0)
})

test('put asks only for the approval when no deposit is needed', async () => {
  const { backend } = fakeBackend()
  const quote = backend.quote
  backend.quote = async (opts) => ({
    ...(await quote(opts)),
    ready: false,
    needsApproval: true,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const error = await startPut(ctx, { path }).catch((e: unknown) => e)
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'insufficient_funds')
  assert.equal(
    error.message,
    'The payer must approve Warm Storage before uploading.'
  )
  assert.match(
    String(error.next?.[0]?.description),
    /^Approve Warm Storage at /
  )
})

test('put --raw skips the upload when the provider already has the piece', async () => {
  const { backend, calls } = fakeBackend({ stored: true })
  const ctx = await context(backend)
  const phases: string[] = []
  ctx.progress = (event) => phases.push(event.phase)
  const path = await file(ctx, 'data.bin', 1024)
  await startPut(ctx, { path, raw: true })
  assert.equal(calls.upload, 0)
  assert.equal(calls.submitted.length, 1)
  assert.ok(phases.includes('link'))
})

test('put streams a CAR even when the provider has the piece', async () => {
  const { backend, calls } = fakeBackend({ stored: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const result = await startPut(ctx, { path })
  assert.equal(calls.upload, 1)
  assert.deepEqual(calls.streamed, [result.resource.pieceCid])
})

test('a CAR put resumed after a failed upload streams the same piece', async () => {
  const { backend, calls } = fakeBackend({ failUploadOnce: true })
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'a.bin'), randomBytes(2_500_000))
  await writeFile(join(dir, 'b.txt'), 'hello world'.repeat(20))
  await assert.rejects(startPut(ctx, { path: dir }))
  const failed = onlyOperation(ctx)
  assert.equal(failed.checkpoint.stored, undefined)
  assert.equal(failed.checkpoint.pieceCid, undefined)
  assert.ok(failed.checkpoint.rootCid)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.resource.rootCid, failed.checkpoint.rootCid)
  assert.equal(calls.streamed.length, 2)
  assert.equal(calls.streamed[0], calls.streamed[1])
  assert.equal(result.resource.pieceCid, calls.streamed[1])
  assert.equal(result.resource.size, failed.checkpoint.size)
})

test('put --include-hidden resumes with the same hidden entries', async () => {
  const { backend, calls } = fakeBackend({ failUploadOnce: true })
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(join(dir, '.git'), { recursive: true })
  await writeFile(join(dir, 'a.bin'), randomBytes(4096))
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main')

  const hidden = await estimatePut({ path: dir, includeHidden: true })
  const plain = await estimatePut({ path: dir })
  assert.equal(hidden.files, 2)
  assert.equal(plain.files, 1)

  await assert.rejects(startPut(ctx, { path: dir, includeHidden: true }))
  const failed = onlyOperation(ctx)
  assert.equal(failed.input.includeHidden, true)
  assert.equal(failed.checkpoint.rootCid, hidden.rootCid)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.resource.rootCid, hidden.rootCid)
  assert.equal(calls.streamed[0], calls.streamed[1])
})

test('a CAR put resumed after its source changed fails with source_changed', async () => {
  const { backend, calls } = fakeBackend({ failUploadOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 4096)
  await assert.rejects(startPut(ctx, { path }))
  const failed = onlyOperation(ctx)
  await writeFile(path, randomBytes(4096))
  await assert.rejects(runOperation(ctx, failed.id), {
    code: 'source_changed',
  })
  assert.equal(calls.streamed.length, 1)
})

test('a source changed during the upload fails with source_changed', async () => {
  const { backend } = fakeBackend()
  let path = ''
  const ctx = await context({
    ...backend,
    async uploadStream({ data }) {
      await writeFile(path, randomBytes(2_100_000))
      // fetch reports a failed body as its own error.
      try {
        for await (const _ of data);
      } catch {
        throw new TypeError('fetch failed')
      }
      throw new Error('the changed source was uploaded')
    },
  })
  path = await file(ctx, 'data.bin', 2_100_000)
  await assert.rejects(startPut(ctx, { path }), { code: 'source_changed' })
})

test('a stored CAR put resumes without its source', async () => {
  const { backend, calls } = fakeBackend({ failWaitOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 4096)
  await assert.rejects(startPut(ctx, { path }))
  const failed = onlyOperation(ctx)
  assert.equal(failed.checkpoint.stored, true)
  await rm(path)
  const result = await resumePut(ctx, failed.id)
  assert.equal(result.resource.pieceCid, failed.checkpoint.pieceCid)
  assert.equal(calls.upload, 1)
})

test('resume refuses a source that changed since the job started', async () => {
  const { backend } = fakeBackend({ failWaitOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  await assert.rejects(startPut(ctx, { path, raw: true }))
  const failed = onlyOperation(ctx)
  await writeFile(path, randomBytes(1024))
  await assert.rejects(runOperation(ctx, failed.id), {
    code: 'source_changed',
  })
})

test('put rejects an input that is a symlink', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 4096)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'index.html'), randomBytes(4096))
  const links = [join(ctx.root, 'file-link'), join(ctx.root, 'dir-link')]
  await symlink(path, links[0] as string)
  await symlink(dir, links[1] as string)

  // A trailing slash must not follow the link either.
  for (const target of [...links, `${links[1]}/`]) {
    const expected = {
      code: 'invalid_input',
      message: `${target} is a symlink; pass the path it points to.`,
    }
    for (const raw of [false, true]) {
      await assert.rejects(startPut(ctx, { path: target, raw }), expected)
      await assert.rejects(estimatePut({ path: target, raw }), expected)
    }
  }
  const { items } = listOperations(ctx.db, {
    chainId: ctx.chainId,
    payer: ctx.payer,
    limit: 1,
  })
  assert.equal(items.length, 0)
  assert.equal(calls.select.length, 0)
})

test('put follows a symlinked parent directory', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'assets', 'app.js'), randomBytes(4096))
  const link = join(ctx.root, 'link')
  await symlink(dir, link)

  for (const path of [join(link, 'assets'), join(link, 'assets', 'app.js')]) {
    await estimatePut({ path })
    assert.equal((await startPut(ctx, { path })).state, 'ready')
  }
})

test('put rejects content below the minimum piece size', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const path = join(ctx.root, 'tiny.txt')
  await writeFile(path, '')
  await assert.rejects(startPut(ctx, { path, raw: true }), {
    code: 'invalid_input',
  })
})

test('put rejects content over the piece limit before packing', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  // A sparse file: its size is past the limit, but it takes no disk space.
  const path = join(ctx.root, 'huge.bin')
  await writeFile(path, '')
  await truncate(path, SIZE_CONSTANTS.MAX_UPLOAD_SIZE + 1)
  const dir = join(ctx.root, 'site')
  await mkdir(dir)
  await writeFile(join(dir, 'huge.bin'), '')
  await truncate(join(dir, 'huge.bin'), SIZE_CONSTANTS.MAX_UPLOAD_SIZE + 1)

  for (const target of [path, dir]) {
    await assert.rejects(startPut(ctx, { path: target }), {
      code: 'invalid_input',
    })
    await assert.rejects(estimatePut({ path: target }), {
      code: 'invalid_input',
    })
  }
  const { items } = listOperations(ctx.db, {
    chainId: ctx.chainId,
    payer: ctx.payer,
    limit: 1,
  })
  assert.equal(items.length, 0)
  await assert.rejects(stat(join(ctx.root, 'state', 'staging')), {
    code: 'ENOENT',
  })
  assert.equal(calls.select.length, 0)
})

test('an interrupted put fails with the abort reason, not operation_failed', async () => {
  const { backend } = fakeBackend()
  const controller = new AbortController()
  const ctx = await context({
    ...backend,
    uploadStream() {
      controller.abort('SIGTERM')
      return Promise.reject(new Error('aborted'))
    },
  })
  ctx.signal = controller.signal
  const path = await file(ctx, 'data.bin', 1024)
  await assert.rejects(startPut(ctx, { path }), { message: 'aborted' })
  const op = onlyOperation(ctx)
  assert.equal(op.executionStatus, 'failed')
  assert.equal(op.error, 'Interrupted')
})

test('delete schedules removal and marks the resource pending', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })
  const events = recordProgress(ctx)

  const removed = await removeResource(ctx, put.resource.ref)
  assert.equal(removed.state, 'removal_pending')
  assert.equal(calls.remove, 1)
  assert.deepEqual(events.at(-1), {
    phase: 'removing',
    message: `Waiting for confirmation of removal transaction ${TX}`,
    data: { transactionHash: TX },
  })
  assert.equal(getResource(ctx.db, put.resource.ref)?.status, 'removal_pending')
  assert.equal(
    getOperation(ctx.db, removed.operationId)?.executionStatus,
    'completed'
  )
  await assert.rejects(removeResource(ctx, put.resource.ref), {
    code: 'invalid_input',
  })
})

test('a reverted removal keeps the resource and is resumable (#2)', async () => {
  const { backend, calls } = fakeBackend({ revertOnce: true })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })

  const error = await removeResource(ctx, put.resource.ref).catch(
    (e: unknown) => e
  )
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'removal_reverted')
  assert.equal(getResource(ctx.db, put.resource.ref)?.status, 'active')
  const operationId = (error.details as { operationId?: string } | undefined)
    ?.operationId as string
  const failed = getOperation(ctx.db, operationId)
  assert.equal(failed?.executionStatus, 'failed')
  assert.equal(failed?.checkpoint.transactionHash, undefined)

  const resumed = await runOperation(ctx, operationId)
  assert.equal(resumed.state, 'removal_pending')
  assert.equal(calls.remove, 2)
})

test('estimatePut sizes a directory and prices it without side effects', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const dir = join(ctx.root, 'site')
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'index.html'), '<h1>hello world</h1>')
  await writeFile(join(dir, 'assets', 'app.js'), 'console.log(1)'.repeat(20))

  const estimate = await estimatePut({ path: dir, backend })
  assert.equal(estimate.kind, 'folder')
  assert.equal(estimate.files, 2)
  assert.ok(estimate.rootCid)
  assert.ok(estimate.size > 0)
  assert.equal(estimate.quote?.ratePerMonth, 123n)
  assert.equal(estimate.placement?.providerId, 7n)
  assert.equal(calls.upload + calls.sign + calls.submitted.length, 0)

  const offline = await estimatePut({ path: dir })
  assert.equal(offline.quote, undefined)
  assert.equal(offline.rootCid, estimate.rootCid)
})

test('estimatePut packs a file by default and sizes it raw with --raw', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const car = await estimatePut({ path, backend })
  assert.equal(car.kind, 'file')
  assert.ok(car.rootCid)
  assert.ok(car.size > 4096)
  const raw = await estimatePut({ path, backend, raw: true })
  assert.equal(raw.rootCid, undefined)
  assert.equal(raw.size, 4096)
  assert.deepEqual(calls.select, [CAR_DATA_SET_METADATA, RAW_DATA_SET_METADATA])
})

test('put stores a second copy that the next provider pulls from the first', async () => {
  const { backend, calls } = fakeBackend({ secondaryProviders: [8n] })
  const ctx = await context(backend)
  const events = recordProgress(ctx)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path, raw: true })
  assert.equal(result.requestedCopies, 2)
  assert.equal(result.copyFailures, undefined)
  assert.deepEqual(result.resource.copies, [
    {
      providerId: '7',
      dataSetId: '100',
      pieceId: '5',
      serviceUrl: 'https://sp.example',
    },
    {
      providerId: '8',
      dataSetId: '100',
      pieceId: '5',
      serviceUrl: 'https://sp8.example',
    },
  ])
  // Both copies are priced together before anything is uploaded.
  assert.deepEqual(calls.quotes, [[7n, 8n]])
  assert.equal(calls.upload, 1)
  // The pull carries the second commit's signature and reads the first copy.
  assert.deepEqual(calls.pulls, [
    {
      serviceURL: 'https://sp8.example',
      sourceUrl: `https://sp.example/public/${result.resource.pieceCid}`,
      extraData: calls.submitted[1],
    },
  ])
  assert.equal(calls.submitted.length, 2)
  const phases = events.map((event) => event.phase)
  assert.ok(phases.lastIndexOf('committing') < phases.indexOf('copying'))
  assert.equal(getResource(ctx.db, result.resource.ref)?.copies.length, 2)
  assert.deepEqual(
    savedOutcome(ctx, getOperation(ctx.db, result.operationId) as Operation),
    result
  )
})

test('a failed pull moves the second copy to another provider', async () => {
  const { backend, calls } = fakeBackend({
    secondaryProviders: [8n, 9n],
    failPulls: 1,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)

  const result = await startPut(ctx, { path })
  assert.deepEqual(
    result.resource.copies.map((copy) => copy.providerId),
    ['7', '9']
  )
  assert.deepEqual(result.copyFailures, [
    { providerId: '8', error: 'pull failed' },
  ])
  assert.deepEqual(calls.excluded.at(-1), [7n, 8n])
  // The abandoned commit for provider 8 was signed but never sent.
  assert.equal(calls.sign, 3)
  assert.equal(calls.submitted.length, 2)
})

test('put keeps one copy when no second provider can store it', async () => {
  const { backend, calls } = fakeBackend({
    secondaryProviders: [8n],
    failPulls: 10,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)

  const result = await startPut(ctx, { path })
  assert.equal(result.state, 'ready')
  assert.equal(result.resource.copies.length, 1)
  assert.equal(result.requestedCopies, 2)
  assert.deepEqual(result.copyFailures, [
    { providerId: '8', error: 'pull failed' },
    { error: 'No other approved provider is reachable.' },
  ])
  assert.equal(calls.submitted.length, 1)

  const { backend: alone } = fakeBackend()
  const single = await startPut(await context(alone), { path })
  assert.equal(single.resource.copies.length, 1)
  assert.deepEqual(single.copyFailures, [
    { error: 'No other approved provider is reachable.' },
  ])
})

test('resume after a dropped second-copy wait finds its commit without sending', async () => {
  const { backend, calls } = fakeBackend({ secondaryProviders: [8n] })
  const wait = backend.waitForCommit
  backend.waitForCommit = (opts) => {
    if (calls.wait === 1) {
      calls.wait++
      return Promise.reject(new Error('connection reset'))
    }
    return wait(opts)
  }
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 2048)
  await assert.rejects(startPut(ctx, { path }), { code: 'operation_failed' })
  const failed = onlyOperation(ctx)
  assert.equal(failed.phase, 'copying')
  assert.ok(failed.checkpoint.secondary?.transactionHash)
  assert.equal(getResource(ctx.db, failed.resourceRef as string), undefined)

  const result = await resumePut(ctx, failed.id)
  assert.equal(result.resource.copies.length, 2)
  assert.equal(calls.upload, 1)
  assert.equal(calls.pulls.length, 1)
  assert.equal(calls.submitted.length, 2)
})

test('delete schedules removal of every copy', async () => {
  const { backend, calls } = fakeBackend({
    secondaryProviders: [8n],
    existingDataSet: true,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })
  assert.equal(put.resource.copies.length, 2)

  const removed = await removeResource(ctx, put.resource.ref)
  assert.equal(removed.state, 'removal_pending')
  assert.deepEqual(calls.removals, ['42/5', '100/5'])
  assert.deepEqual(
    removed.removals.map((removal) => removal.state),
    ['scheduled', 'scheduled']
  )
  assert.equal(removed.resources[0]?.status, 'removal_pending')
})

test('a resumed delete skips the copies already scheduled', async () => {
  // Copies in data sets 42 and 100, so each has its own on-chain state.
  const { backend, calls } = fakeBackend({
    secondaryProviders: [8n],
    existingDataSet: true,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })
  let waits = 0
  const wait = backend.waitForRemoval
  backend.waitForRemoval = (options) =>
    ++waits === 2 ? Promise.resolve({ scheduled: false }) : wait(options)

  const error = await removeResource(ctx, put.resource.ref).catch(
    (e: unknown) => e
  )
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'removal_reverted')
  assert.equal(getResource(ctx.db, put.resource.ref)?.status, 'active')
  const failed = onlyFailed(ctx)
  assert.deepEqual(
    failed.checkpoint.removals?.map((removal) => removal.scheduled ?? false),
    [true, false]
  )

  const resumed = await runOperation(ctx, failed.id)
  assert.equal(resumed.state, 'removal_pending')
  assert.equal(calls.remove, 3)
})

test('estimatePut prices both copies and names the second provider', async () => {
  const { backend, calls } = fakeBackend({ secondaryProviders: [8n] })
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const estimate = await estimatePut({ path, backend })
  assert.equal(estimate.secondaryPlacement?.providerId, 8n)
  assert.deepEqual(calls.quotes, [[7n, 8n]])
  assert.equal(calls.pulls.length + calls.sign, 0)
})

test('estimatePut warns about a new data set and a missing second copy', async () => {
  const { backend } = fakeBackend()
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const estimate = await estimatePut({ path, backend, raw: true })
  assert.deepEqual(
    estimate.warnings?.map((w) => [w.code, w.providerId]),
    [
      ['new_data_set', '7'],
      ['one_copy', undefined],
    ]
  )
  assert.match(
    estimate.warnings?.[0]?.message ?? '',
    /Provider 7 has no data set for this upload/
  )
})

test('estimatePut names why choosing the second provider failed', async () => {
  const { backend } = fakeBackend({ existingDataSet: true })
  backend.selectSecondaryPlacement = () =>
    Promise.reject(new Error('ping failed'))
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const estimate = await estimatePut({ path, backend })
  assert.equal(estimate.secondaryPlacement, undefined)
  assert.deepEqual(
    estimate.warnings?.map((w) => w.code),
    ['one_copy']
  )
  assert.match(estimate.warnings?.[0]?.message ?? '', /\(ping failed\)/)
})

test('estimatePut warns only about the copy that creates a data set', async () => {
  const { backend } = fakeBackend({
    existingDataSet: true,
    secondaryProviders: [8n],
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)

  const estimate = await estimatePut({ path, backend })
  assert.equal(estimate.quote?.rateIncreasePerMonth, 121n)
  assert.deepEqual(
    estimate.warnings?.map((w) => [w.code, w.providerId]),
    [['new_data_set', '8']]
  )
})

test('put warns on stderr before and after it creates data sets', async () => {
  const { backend } = fakeBackend({ secondaryProviders: [8n] })
  const ctx = await context(backend)
  const warnings: string[] = []
  ctx.warn = (message) => warnings.push(message)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path, raw: true })
  assert.deepEqual(
    result.warnings?.map((w) => [w.code, w.providerId, w.dataSetId]),
    [
      ['new_data_set', '7', '100'],
      ['new_data_set', '8', '100'],
    ]
  )
  assert.equal(warnings.length, 4)
  assert.match(warnings[0] ?? '', /^Provider 7 has no data set/)
  assert.match(warnings[1] ?? '', /^Provider 8 has no data set/)
  assert.match(warnings[2] ?? '', /^Created data set 100 on provider 7/)
})

test('put into an existing data set warns only about the missing copy', async () => {
  const { backend } = fakeBackend({ existingDataSet: true })
  const ctx = await context(backend)
  const warnings: string[] = []
  ctx.warn = (message) => warnings.push(message)
  const path = await file(ctx, 'report.pdf', 4096)

  const result = await startPut(ctx, { path })
  assert.deepEqual(
    result.warnings?.map((w) => w.code),
    ['missing_copy']
  )
  assert.deepEqual(warnings, ['Stored 1 of 2 copies; copyFailures says why.'])
  assert.deepEqual(
    savedOutcome(ctx, getOperation(ctx.db, result.operationId) as Operation),
    result
  )
})

test('a completed put keeps its warnings after one of its copies is deleted', async () => {
  // Copies in data sets 42 (existing) and 100 (created), so a delete can
  // remove the first copy alone.
  const { backend } = fakeBackend({
    secondaryProviders: [8n],
    existingDataSet: true,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'report.pdf', 4096)
  const put = await startPut(ctx, { path, raw: true })
  const [primary] = put.resource.copies
  assert.ok(primary)

  await startRemove(ctx, {
    target: put.resource.ref,
    copies: [{ ...primary, resourceRef: put.resource.ref }],
  })
  assert.deepEqual(
    getResource(ctx.db, put.resource.ref)?.copies.map((c) => c.providerId),
    ['8']
  )

  const outcome = savedOutcome(
    ctx,
    getOperation(ctx.db, put.operationId) as Operation
  )
  assert.deepEqual(outcome.state === 'ready' && outcome.warnings, put.warnings)
  assert.deepEqual(
    put.warnings?.map((w) => [w.code, w.providerId, w.dataSetId]),
    [['new_data_set', '8', '100']]
  )
})

/** The only failed operation of a context's account. */
function onlyFailed(ctx: JobContext) {
  const { items } = listOperations(ctx.db, {
    chainId: ctx.chainId,
    payer: ctx.payer,
    limit: 10,
    incomplete: true,
  })
  assert.equal(items.length, 1)
  return items[0] as NonNullable<(typeof items)[0]>
}

/** A copy no managed resource holds, as filecoin-api reports it. */
function indexedCopy(dataSetId: string, pieceId: string) {
  return {
    providerId: '9',
    serviceUrl: 'https://sp9.example',
    dataSetId,
    pieceId,
    source: 'filecoin-pin',
  }
}

test('delete removes copies no managed resource holds', async () => {
  const { backend, calls } = fakeBackend()
  const ctx = await context(backend)

  const removed = await startRemove(ctx, {
    target: 'bafkzcibpiece',
    copies: [indexedCopy('500', '1'), indexedCopy('501', '3')],
  })
  assert.deepEqual(calls.states, ['500/1', '501/3'])
  assert.deepEqual(calls.removals, ['500/1', '501/3'])
  assert.deepEqual(removed, {
    operationId: removed.operationId,
    state: 'removal_pending',
    target: 'bafkzcibpiece',
    removals: [
      {
        dataSetId: '500',
        pieceId: '1',
        providerId: '9',
        source: 'filecoin-pin',
        state: 'scheduled',
        transactionHash: TX,
      },
      {
        dataSetId: '501',
        pieceId: '3',
        providerId: '9',
        source: 'filecoin-pin',
        state: 'scheduled',
        transactionHash: TX,
      },
    ],
    resources: [],
  })
  const op = getOperation(ctx.db, removed.operationId) as Operation
  assert.equal(op.resourceRef, undefined)
  assert.deepEqual(op.input, { target: 'bafkzcibpiece' })
  assert.deepEqual(savedOutcome(ctx, op), removed)
})

test('delete skips copies the chain shows scheduled or removed', async () => {
  const { backend, calls } = fakeBackend({
    pieces: { '500/1': 'scheduled', '502/0': 'removed' },
  })
  const ctx = await context(backend)

  const removed = await startRemove(ctx, {
    target: 'bafkzcibpiece',
    copies: [
      indexedCopy('500', '1'),
      indexedCopy('501', '3'),
      indexedCopy('502', '0'),
    ],
  })
  assert.deepEqual(calls.removals, ['501/3'])
  assert.deepEqual(
    removed.removals.map((removal) => removal.state),
    ['already_scheduled', 'scheduled', 'removed']
  )
})

test('delete with every copy gone saves no operation', async () => {
  const { backend, calls } = fakeBackend({ pieces: { '500/1': 'removed' } })
  const ctx = await context(backend)

  await assert.rejects(
    startRemove(ctx, { target: '500/1', copies: [indexedCopy('500', '1')] }),
    { code: 'invalid_input' }
  )
  assert.equal(calls.remove, 0)
  assert.equal(
    listOperations(ctx.db, { chainId: ctx.chainId, payer: ctx.payer, limit: 1 })
      .items.length,
    0
  )
})

test('delete refuses a data set another wallet pays for', async () => {
  const { backend, calls } = fakeBackend()
  const state = backend.pieceState
  backend.pieceState = async (opts) => ({
    ...(await state(opts)),
    payer: '0x00000000000000000000000000000000000000bb',
  })
  const ctx = await context(backend)

  await assert.rejects(
    startRemove(ctx, { target: '500/1', copies: [indexedCopy('500', '1')] }),
    { code: 'invalid_input', message: /is paid for by 0x0+bb/ }
  )
  assert.equal(calls.remove, 0)
})

test('a delete of some copies keeps the resource active with the rest', async () => {
  const { backend } = fakeBackend({
    secondaryProviders: [8n],
    existingDataSet: true,
  })
  const ctx = await context(backend)
  const path = await file(ctx, 'data.bin', 1024)
  const put = await startPut(ctx, { path })
  const [first, second] = put.resource.copies

  const removed = await startRemove(ctx, {
    target: '42/5',
    copies: [{ ...(first as Copy), resourceRef: put.resource.ref }],
  })
  assert.deepEqual(removed.resources, [{ ...put.resource, copies: [second] }])
  const op = getOperation(ctx.db, removed.operationId) as Operation
  assert.equal(op.resourceRef, put.resource.ref)

  const rest = await removeResource(ctx, put.resource.ref)
  assert.deepEqual(rest.resources, [
    { ...put.resource, copies: [second], status: 'removal_pending' },
  ])
})

test('a resumed delete checks the chain before it signs again', async () => {
  const { backend, calls } = fakeBackend({ revertOnce: true })
  const ctx = await context(backend)
  const error = await startRemove(ctx, {
    target: '500/1',
    copies: [indexedCopy('500', '1')],
  }).catch((e: unknown) => e)
  assert.ok(error instanceof CliError)
  assert.equal(error.code, 'removal_reverted')
  const failed = onlyOperation(ctx)

  // Another machine removed the piece before the resume.
  const state = backend.pieceState
  backend.pieceState = () => Promise.resolve({ payer: PAYER, state: 'removed' })
  const resumed = await runOperation(ctx, failed.id)
  backend.pieceState = state
  assert.equal(resumed.state, 'removal_pending')
  assert.equal(calls.remove, 1)
  assert.deepEqual(
    resumed.state === 'removal_pending' &&
      resumed.removals.map((removal) => removal.state),
    ['removed']
  )
})
