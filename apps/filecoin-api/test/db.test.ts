import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { type DbStats, openNetworkDb } from '../src/db.ts'
import type { Bindings } from '../src/networks.ts'
import { sql } from '../src/sql.ts'
import { fakeDb, ipniNotFound, rows } from './helpers.ts'

describe('openNetworkDb', () => {
  it('returns undefined when the network binding is missing', () => {
    const dbFactory = vi.fn()
    const stats: DbStats = { queries: 0, ms: 0 }
    const emptyEnv = { ...env, HYPERDRIVE_CALIBRATION: undefined } as Bindings
    expect(
      openNetworkDb(emptyEnv, 'calibration', dbFactory, stats)
    ).toBeUndefined()
    expect(dbFactory).not.toHaveBeenCalled()
  })

  it('does not call dbFactory or close when no query runs', async () => {
    const fake = fakeDb()
    const dbFactory = vi.fn(() => fake.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )
    expect(opened).toBeDefined()
    expect(opened?.isOpen).toBe(false)
    expect(dbFactory).not.toHaveBeenCalled()

    await opened?.close()
    expect(dbFactory).not.toHaveBeenCalled()
    expect(fake.closed).toBe(0)
    expect(stats.queries).toBe(0)
  })

  it('opens the client once on first query and closes it once', async () => {
    const fake = fakeDb(() => [{ ok: true }])
    const dbFactory = vi.fn(() => fake.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )
    expect(opened).toBeDefined()

    await opened?.db.query(sql`select 1`)
    expect(dbFactory).toHaveBeenCalledTimes(1)
    expect(opened?.isOpen).toBe(true)

    await opened?.db.query(sql`select 2`)
    expect(dbFactory).toHaveBeenCalledTimes(1)
    expect(stats.queries).toBe(2)

    await opened?.close()
    expect(fake.closed).toBe(1)
    expect(opened?.isOpen).toBe(false)

    await opened?.close()
    expect(fake.closed).toBe(1)
  })
})

describe('networkMiddleware', () => {
  it('skips dbFactory and waitUntil when route validation returns 400', async () => {
    const fake = fakeDb()
    const dbFactory = vi.fn(() => fake.db)
    const app = createApp({ dbFactory, ipniFetch: ipniNotFound })
    const ctx = createExecutionContext()
    const waitUntil = vi.spyOn(ctx, 'waitUntil')

    const res = await app.request(
      '/v1/calibration/data-sets?payer=not-an-address',
      undefined,
      env as Bindings,
      ctx
    )
    await waitOnExecutionContext(ctx)

    expect(res.status).toBe(400)
    expect(dbFactory).not.toHaveBeenCalled()
    expect(fake.closed).toBe(0)
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('opens and closes the client via waitUntil when a route queries the db', async () => {
    const fake = fakeDb(() => [rows.provider])
    const dbFactory = vi.fn(() => fake.db)
    const app = createApp({ dbFactory, ipniFetch: ipniNotFound })
    const ctx = createExecutionContext()
    const waitUntil = vi.spyOn(ctx, 'waitUntil')

    const res = await app.request(
      '/v1/calibration/providers/2',
      undefined,
      env as Bindings,
      ctx
    )
    await waitOnExecutionContext(ctx)

    expect(res.status).toBe(200)
    expect(dbFactory).toHaveBeenCalledTimes(1)
    expect(fake.closed).toBe(1)
    expect(waitUntil).toHaveBeenCalledTimes(1)
  })
})
