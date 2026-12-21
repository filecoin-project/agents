import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import {
  type DbStats,
  isConnectionLost,
  isDatabaseUnavailable,
  openNetworkDb,
} from '../src/db.ts'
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

  it('retries once on a fresh client when a query fails with CONNECTION_CLOSED', async () => {
    const first = fakeDb(() => {
      throw Object.assign(new Error('write CONNECTION_CLOSED host:5432'), {
        code: 'CONNECTION_CLOSED',
      })
    })
    const second = fakeDb(() => [{ ok: true }])
    const dbFactory = vi
      .fn()
      .mockReturnValueOnce(first.db)
      .mockReturnValueOnce(second.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    const result = await opened?.db.query(sql`select 1`)
    expect(result).toEqual([{ ok: true }])
    expect(dbFactory).toHaveBeenCalledTimes(2)
    expect(first.closed).toBe(1)
    expect(second.closed).toBe(0)
    expect(stats.queries).toBe(1)

    await opened?.close()
    expect(second.closed).toBe(1)
  })

  it('retries once when Hyperdrive reports a lost origin connection', async () => {
    const first = fakeDb(() => {
      throw new Error('Connection to the origin database was lost.')
    })
    const second = fakeDb(() => [{ ok: true }])
    const dbFactory = vi
      .fn()
      .mockReturnValueOnce(first.db)
      .mockReturnValueOnce(second.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    const result = await opened?.db.query(sql`select 1`)
    expect(result).toEqual([{ ok: true }])
    expect(dbFactory).toHaveBeenCalledTimes(2)
    expect(first.closed).toBe(1)
    await opened?.close()
    expect(second.closed).toBe(1)
  })

  it('stops after one retry when the fresh connection also fails', async () => {
    const err = Object.assign(new Error('write CONNECTION_CLOSED host:5432'), {
      code: 'CONNECTION_CLOSED',
    })
    const first = fakeDb(() => {
      throw err
    })
    const second = fakeDb(() => {
      throw err
    })
    const dbFactory = vi
      .fn()
      .mockReturnValueOnce(first.db)
      .mockReturnValueOnce(second.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    await expect(opened?.db.query(sql`select 1`)).rejects.toThrow(
      'CONNECTION_CLOSED'
    )
    expect(dbFactory).toHaveBeenCalledTimes(2)
    expect(first.closed).toBe(1)
    expect(second.closed).toBe(0)
    await opened?.close()
    expect(second.closed).toBe(1)
  })

  it('does not retry non-connection errors', async () => {
    const first = fakeDb(() => {
      throw Object.assign(new Error('syntax error'), { code: '42601' })
    })
    const dbFactory = vi.fn(() => first.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    await expect(opened?.db.query(sql`select 1`)).rejects.toThrow(
      'syntax error'
    )
    expect(dbFactory).toHaveBeenCalledTimes(1)
    expect(first.closed).toBe(0)
    await opened?.close()
    expect(first.closed).toBe(1)
  })

  it('shares one replacement client across concurrent connection-lost failures', async () => {
    const err = Object.assign(new Error('write CONNECTION_CLOSED host:5432'), {
      code: 'CONNECTION_CLOSED',
    })
    const first = fakeDb(() => Promise.reject(err))
    const second = fakeDb(() => [{ ok: true }])
    const dbFactory = vi
      .fn()
      .mockReturnValueOnce(first.db)
      .mockReturnValueOnce(second.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    const results = await Promise.all([
      opened?.db.query(sql`select 1`),
      opened?.db.query(sql`select 2`),
    ])
    expect(results).toEqual([[{ ok: true }], [{ ok: true }]])
    expect(dbFactory).toHaveBeenCalledTimes(2)
    expect(first.closed).toBe(1)
    expect(second.closed).toBe(0)

    await opened?.close()
    expect(second.closed).toBe(1)
  })

  it('does not leak a replacement client when close runs during retry cleanup', async () => {
    let finishFirstClose: (() => void) | undefined
    const firstClosed = new Promise<void>((resolve) => {
      finishFirstClose = resolve
    })
    let firstCloseCount = 0
    const first = {
      query() {
        return Promise.reject(
          Object.assign(new Error('write CONNECTION_CLOSED host:5432'), {
            code: 'CONNECTION_CLOSED',
          })
        )
      },
      close() {
        firstCloseCount++
        return firstClosed
      },
    }
    const second = fakeDb(() => [{ ok: true }])
    const dbFactory = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second.db)
    const stats: DbStats = { queries: 0, ms: 0 }
    const opened = openNetworkDb(
      env as Bindings,
      'calibration',
      dbFactory,
      stats
    )

    const pending = opened?.db.query(sql`select 1`)
    // Let the first query reject and start closing `first`.
    await Promise.resolve()
    await Promise.resolve()
    await opened?.close()
    finishFirstClose?.()

    await expect(pending).rejects.toThrow('CONNECTION_CLOSED')
    expect(dbFactory).toHaveBeenCalledTimes(2)
    expect(firstCloseCount).toBe(1)
    expect(second.closed).toBe(1)
    expect(second.queries).toHaveLength(0)
  })
})

describe('isConnectionLost', () => {
  it('matches dropped connection codes and Hyperdrive origin loss', () => {
    expect(isConnectionLost({ code: 'CONNECTION_CLOSED' })).toBe(true)
    expect(isConnectionLost({ code: '57P01' })).toBe(true)
    expect(isConnectionLost({ code: '08006' })).toBe(true)
    expect(
      isConnectionLost(new Error('Connection to the origin database was lost.'))
    ).toBe(true)
    expect(isConnectionLost({ code: '42601', message: 'syntax error' })).toBe(
      false
    )
    expect(isConnectionLost(null)).toBe(false)
  })
})

describe('isDatabaseUnavailable', () => {
  it('matches dropped connections, connect timeouts, connection limits, and Hyperdrive origin errors', () => {
    expect(isDatabaseUnavailable({ code: 'CONNECTION_CLOSED' })).toBe(true)
    expect(isDatabaseUnavailable({ code: 'CONNECT_TIMEOUT' })).toBe(true)
    expect(isDatabaseUnavailable({ code: '08001' })).toBe(true)
    expect(isDatabaseUnavailable({ code: '53300' })).toBe(true)
    expect(
      isDatabaseUnavailable(
        new Error('Connection to the origin database was lost.')
      )
    ).toBe(true)
    expect(
      isDatabaseUnavailable(
        Object.assign(
          new Error('Failed to acquire a connection from the pool.'),
          {
            code: '58000',
          }
        )
      )
    ).toBe(true)
    expect(
      isDatabaseUnavailable(
        Object.assign(
          new Error('Server connection attempt failed: connection_refused'),
          { code: '58000' }
        )
      )
    ).toBe(true)
    expect(
      isDatabaseUnavailable(
        Object.assign(new Error('some other wire error'), { code: '58000' })
      )
    ).toBe(false)
    expect(isDatabaseUnavailable({ code: 'QUERY_TIMEOUT' })).toBe(false)
    expect(
      isDatabaseUnavailable({ code: '42601', message: 'syntax error' })
    ).toBe(false)
    expect(isDatabaseUnavailable(null)).toBe(false)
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
