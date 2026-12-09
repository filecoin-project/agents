import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openDatabase } from '../src/state/db.ts'
import {
  acquireOperation,
  createOperation,
  getOperation,
  listOperations,
  releaseOperation,
  updateOperation,
} from '../src/state/operations.ts'
import {
  findResourcesByCid,
  getResource,
  type Resource,
  saveResource,
} from '../src/state/resources.ts'
import { tempDir } from './helpers.ts'

const scope = { chainId: 314159, payer: '0xabc' }

/** A resource fixture. */
function resource(ref: string, createdAt: string): Resource {
  return {
    ref,
    kind: 'folder',
    name: 'site',
    ...scope,
    pieceCid: `piece-${ref}`,
    rootCid: `root-${ref}`,
    size: 1024,
    copies: [
      {
        providerId: '1',
        dataSetId: '2',
        pieceId: '3',
        serviceUrl: 'https://sp',
      },
    ],
    url: 'https://sp/ipfs/root/',
    status: 'active',
    createdAt,
  }
}

test('migrations are idempotent', async () => {
  const dir = await tempDir()
  openDatabase(dir).close()
  const db = openDatabase(dir)
  const row = db.prepare('PRAGMA user_version').get() as {
    user_version: number
  }
  assert.equal(row.user_version, 5)
  db.close()
})

test('resources round-trip and look up by ref or CID within scope', async () => {
  const db = openDatabase(await tempDir())
  const a = resource('res_a', '2026-01-01T00:00:00Z')
  const b = {
    ...resource('res_b', '2026-01-02T00:00:00Z'),
    rootCid: a.rootCid,
  }
  saveResource(db, a)
  saveResource(db, b)
  assert.deepEqual(getResource(db, 'res_a', scope), a)
  assert.equal(
    getResource(db, 'res_a', { ...scope, payer: '0xdef' }),
    undefined
  )
  assert.deepEqual(
    findResourcesByCid(db, scope, a.rootCid as string).map((r) => r.ref),
    ['res_b', 'res_a']
  )
  assert.equal(findResourcesByCid(db, scope, a.pieceCid)[0]?.ref, 'res_a')
  assert.equal(
    findResourcesByCid(db, { ...scope, payer: '0xdef' }, a.pieceCid).length,
    0
  )

  const pending = { ...a, status: 'removal_pending' as const }
  saveResource(db, pending)
  assert.equal(getResource(db, 'res_a', scope)?.status, 'removal_pending')
  db.close()
})

test('rows saved by earlier versions read with serviceUrl and a lowercase payer', async () => {
  const db = openDatabase(await tempDir())
  const legacy = {
    providerId: '1',
    dataSetId: '2',
    pieceId: '3',
    serviceURL: 'https://sp',
  }
  db.prepare(
    `INSERT INTO resources
      (ref, kind, name, chain_id, payer, piece_cid, root_cid, size, copies, url,
       encrypted, encryption_group, status, created_at)
     VALUES ('res_old', 'file', 'a.txt', '314159', '0xABC', 'piece', NULL, 1,
       ?, NULL, 0, NULL, 'active', '2026-01-01T00:00:00Z')`
  ).run(JSON.stringify([legacy]))
  const saved = getResource(db, 'res_old', scope)
  assert.equal(saved?.chainId, 314159)
  assert.equal(saved?.payer, '0xabc')
  assert.deepEqual(saved?.copies, [
    { providerId: '1', dataSetId: '2', pieceId: '3', serviceUrl: 'https://sp' },
  ])

  const op = createOperation(db, {
    ...scope,
    action: 'put',
    input: {},
    checkpoint: {
      secondary: {
        failures: [],
        copy: legacy as unknown as Resource['copies'][number],
      },
    },
  })
  assert.deepEqual(getOperation(db, op.id, scope)?.checkpoint.secondary?.copy, {
    providerId: '1',
    dataSetId: '2',
    pieceId: '3',
    serviceUrl: 'https://sp',
  })
  db.close()
})

test('operations merge checkpoints and filter incomplete jobs', async () => {
  const db = openDatabase(await tempDir())
  const op = createOperation(db, {
    action: 'put',
    resourceRef: 'res_x',
    ...scope,
    input: { sourcePath: '/tmp/x', kind: 'file' },
  })
  assert.equal(op.phase, 'queued')
  assert.equal(op.executionStatus, 'pending')
  updateOperation(db, op.id, {
    checkpoint: { pieceCid: 'p' },
    phase: 'storing',
  })
  updateOperation(db, op.id, { checkpoint: { transactionHash: '0x01' } })
  assert.deepEqual(getOperation(db, op.id)?.checkpoint, {
    pieceCid: 'p',
    transactionHash: '0x01',
  })
  assert.equal(
    listOperations(db, { ...scope, limit: 10, incomplete: true }).items.length,
    1
  )
  updateOperation(db, op.id, { executionStatus: 'completed' })
  assert.equal(
    listOperations(db, { ...scope, limit: 10, incomplete: true }).items.length,
    0
  )
})

test('acquireOperation refuses a job held by a live process', async () => {
  const db = openDatabase(await tempDir())
  const op = createOperation(db, {
    action: 'put',
    resourceRef: 'res_y',
    ...scope,
    input: {},
  })
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'])
  try {
    updateOperation(db, op.id, { executionStatus: 'running', pid: child.pid })
    assert.throws(() => acquireOperation(db, op.id), {
      code: 'operation_running',
    })
  } finally {
    child.kill()
  }
  await new Promise((resolve) => child.once('exit', resolve))
  const taken = acquireOperation(db, op.id)
  assert.equal(taken.pid, process.pid)
  assert.equal(taken.executionStatus, 'running')
  releaseOperation(op.id)
})

test('acquireOperation refuses a second caller in the same process', async () => {
  const db = openDatabase(await tempDir())
  const op = createOperation(db, {
    action: 'put',
    resourceRef: 'res_z',
    ...scope,
    input: {},
  })
  acquireOperation(db, op.id)
  try {
    assert.throws(() => acquireOperation(db, op.id), {
      code: 'operation_running',
    })
  } finally {
    releaseOperation(op.id)
  }
})

test('acquireOperation takes over a job left running under a reused PID', async () => {
  const db = openDatabase(await tempDir())
  const op = createOperation(db, {
    action: 'delete',
    resourceRef: 'res_w',
    ...scope,
    input: {},
  })
  // A crashed run whose PID now belongs to this process.
  updateOperation(db, op.id, { executionStatus: 'running', pid: process.pid })
  const taken = acquireOperation(db, op.id)
  assert.equal(taken.executionStatus, 'running')
  releaseOperation(op.id)
})

/** Seed a legacy `state.db` at an older `user_version` to test migrations. */
async function seedLegacyDb(options: {
  version: number
  kindCheck?: string
  actionCheck: string
  resourceRefNotNull?: boolean
  seedSql: string
}): Promise<string> {
  const dir = await tempDir()
  const raw = new DatabaseSync(join(dir, 'state.db'))
  const kindCol = options.kindCheck
    ? `kind TEXT NOT NULL CHECK (kind IN (${options.kindCheck}))`
    : 'kind TEXT'
  const refCol = options.resourceRefNotNull
    ? 'resource_ref TEXT NOT NULL'
    : 'resource_ref TEXT'
  raw.exec(`
    CREATE TABLE resources (ref TEXT PRIMARY KEY, ${kindCol}, name TEXT,
      chain_id TEXT, payer TEXT, piece_cid TEXT, root_cid TEXT, size INTEGER,
      copies TEXT NOT NULL DEFAULT '[]', url TEXT,
      status TEXT NOT NULL DEFAULT 'active', created_at TEXT);
    CREATE TABLE operations (id TEXT PRIMARY KEY,
      action TEXT NOT NULL CHECK (action IN (${options.actionCheck})),
      ${refCol}, chain_id TEXT, payer TEXT, execution_status TEXT,
      phase TEXT, input TEXT NOT NULL DEFAULT '{}',
      checkpoint TEXT NOT NULL DEFAULT '{}', pid INTEGER, error TEXT,
      created_at TEXT, updated_at TEXT);
    ${options.seedSql}
    PRAGMA user_version = ${options.version};
  `)
  raw.close()
  return dir
}

test('listOperations pages with nextCursor', async () => {
  const db = openDatabase(await tempDir())
  for (const day of [1, 2, 3, 4, 5]) {
    createOperation(db, {
      id: `op_${day}`,
      action: 'put',
      resourceRef: `res_${day}`,
      ...scope,
      input: {},
    })
    db.prepare('UPDATE operations SET updated_at = ? WHERE id = ?').run(
      `2026-01-0${day}T00:00:00Z`,
      `op_${day}`
    )
  }
  const first = listOperations(db, { ...scope, limit: 2 })
  assert.deepEqual(
    first.items.map((op) => op.id),
    ['op_5', 'op_4']
  )
  assert.ok(first.nextCursor)
  const second = listOperations(db, {
    ...scope,
    limit: 2,
    cursor: first.nextCursor,
  })
  assert.deepEqual(
    second.items.map((op) => op.id),
    ['op_3', 'op_2']
  )
  const last = listOperations(db, {
    ...scope,
    limit: 2,
    cursor: second.nextCursor,
  })
  assert.deepEqual(
    last.items.map((op) => op.id),
    ['op_1']
  )
  assert.equal(last.nextCursor, undefined)
  assert.throws(() => listOperations(db, { ...scope, limit: 2, cursor: 'x' }), {
    code: 'invalid_input',
  })
  db.close()
})

test('migration renames saved rm operations to delete', async () => {
  const dir = await seedLegacyDb({
    version: 1,
    actionCheck: "'put', 'rm'",
    seedSql: `INSERT INTO operations VALUES ('op_old', 'rm', 'res_a', '314159', '0xabc',
      'completed', 'done', '{}', '{}', NULL, NULL, 't', 't');`,
  })
  const db = openDatabase(dir)
  assert.equal(getOperation(db, 'op_old')?.action, 'delete')
  db.close()
})

test('migration renames the artifact kind to folder', async () => {
  const dir = await seedLegacyDb({
    version: 2,
    kindCheck: "'file', 'artifact'",
    actionCheck: "'put', 'delete'",
    seedSql: `
      INSERT INTO resources VALUES ('res_a', 'artifact', 'site', '314159',
        '0xabc', 'piece-a', 'root-a', 1024, '[]', NULL, 'active', 't');
      INSERT INTO resources VALUES ('res_b', 'file', 'a.txt', '314159',
        '0xabc', 'piece-b', NULL, 512, '[]', NULL, 'active', 't');
      INSERT INTO operations VALUES ('op_old', 'put', 'res_a', '314159', '0xabc',
        'running', 'storing', '{"kind":"artifact","name":"site"}', '{}', NULL,
        NULL, 't', 't');
    `,
  })
  const db = openDatabase(dir)
  assert.equal(getResource(db, 'res_a', scope)?.kind, 'folder')
  assert.equal(getResource(db, 'res_b', scope)?.kind, 'file')
  assert.deepEqual(getOperation(db, 'op_old')?.input, {
    kind: 'folder',
    name: 'site',
  })
  db.close()
})

test('migration keeps saved operations and allows one without a resource', async () => {
  const dir = await seedLegacyDb({
    version: 3,
    actionCheck: "'put', 'delete'",
    resourceRefNotNull: true,
    seedSql: `INSERT INTO operations VALUES ('op_old', 'delete', 'res_a', '314159',
      '0xabc', 'failed', 'removing', '{}', '{}', NULL, NULL, 't', 't');`,
  })
  const db = openDatabase(dir)
  assert.equal(getOperation(db, 'op_old')?.resourceRef, 'res_a')
  const op = createOperation(db, {
    action: 'delete',
    ...scope,
    input: { target: '39723/0' },
  })
  assert.equal(getOperation(db, op.id)?.resourceRef, undefined)
  db.close()
})
