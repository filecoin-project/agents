import assert from 'node:assert/strict'
import { test } from 'node:test'
import { put } from '../src/commands/put.ts'

/** A dry-run result for a raw file that creates one data set of two. */
const dryRun = {
  dryRun: true,
  estimate: {
    kind: 'file' as const,
    name: 'hello-raw.txt',
    size: 170,
    files: 1,
    network: 'calibration',
    authorization: 'ready' as const,
    provider: {
      id: '9',
      serviceUrl: 'https://calib.ezpdpz.net',
      dataSetId: '59753',
    },
    secondaryProvider: { id: '2', serviceUrl: 'https://calib2.ezpdpz.net' },
    cost: {
      token: 'USDFC' as const,
      ready: true,
      depositNeeded: '0',
      needsApproval: false,
      rateIncreasePerMonth: '0.120000000720672',
      ratePerMonth: '0.240000001441549102',
      lockup: '0.620000000720672',
      newDataSets: 1,
      burnRatePerMonthAfter: '1.6233',
      availableFundsAfter: '3.397',
      runwayDaysAfter: 62,
      copies: [
        {
          providerId: '9',
          dataSetId: '59753',
          rateIncreasePerMonth: '0.000000000000001',
          dataSetRatePerMonth: '0.120000000720774551',
          lockup: '0',
          reserveLockup: '0',
        },
        {
          providerId: '2',
          rateIncreasePerMonth: '0.120000000720671',
          dataSetRatePerMonth: '0.120000000720774551',
          lockup: '0.620000000720672',
          reserveLockup: '0.5',
        },
      ],
    },
    warnings: [
      {
        code: 'new_data_set' as const,
        providerId: '2',
        message: 'Provider 2 has no data set for this upload.',
      },
    ],
    checkedAt: '2026-12-09T18:11:44.962Z',
  },
}

test('put --dry-run output schema accepts the cost breakdown and warnings', () => {
  assert.ok(put.output)
  assert.deepEqual(put.output.parse(dryRun), dryRun)
})

test('put --dry-run human output leads with the cost increase', () => {
  assert.equal(
    put.human?.(dryRun),
    [
      'Would store file hello-raw.txt: 170 B, 1 file(s) on calibration',
      'authorization: ready',
      'provider: 9 (https://calib.ezpdpz.net), data set 59753',
      'second copy: 2 (https://calib2.ezpdpz.net), new data set',
      'cost: +0.12 USDFC/month (1 new data set), lockup 0.62 USDFC, funded',
      'after: burn rate 1.6233 USDFC/month, available 3.397 USDFC, runway 62 days',
      'warning: Provider 2 has no data set for this upload.',
    ].join('\n')
  )
})
