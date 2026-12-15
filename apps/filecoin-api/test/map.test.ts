import { calibration, mainnet } from '@filoz/synapse-core/chains'
import { describe, expect, it } from 'vitest'
import { NETWORKS } from '../src/networks.ts'
import { amount, formatUnits } from '../src/queries/map.ts'

describe('formatUnits', () => {
  it.each([
    [0n, 18, '0'],
    [1n, 18, '0.000000000000000001'],
    [312_000_000_000_000_000n, 18, '0.312'],
    [1_000_000_000_000_000_000n, 18, '1'],
    [420_000_000_000n, 9, '420'],
    [123_450_000_000_000_000_000n, 18, '123.45'],
    [-1n, 18, '-0.000000000000000001'],
    [-1_500_000_000_000_000_000n, 18, '-1.5'],
    [-1_000_000_000_000_000_000n, 18, '-1'],
    [123n, 0, '123'],
    [-5n, 0, '-5'],
  ])('formats %s with %i decimals as %s', (value, decimals, expected) => {
    expect(formatUnits(value, decimals)).toBe(expected)
  })

  it.each([-1, 1.5, Number.NaN])('rejects invalid decimals %s', (decimals) => {
    expect(() => formatUnits(1n, decimals)).toThrow(RangeError)
  })
})

describe('amount', () => {
  it('returns base units unchanged when decimals is null', () => {
    expect(amount('312000000000000000', null)).toBe('312000000000000000')
  })

  it('formats known-token amounts', () => {
    expect(amount('312000000000000000', 18)).toBe('0.312')
    expect(amount('0', 18)).toBe('0')
  })
})

describe('NETWORKS constants', () => {
  it('matches synapse-core chain constants', () => {
    expect(NETWORKS.calibration.genesisTimestamp).toBe(
      calibration.genesisTimestamp
    )
    expect(
      NETWORKS.calibration.tokens[
        calibration.contracts.usdfc.address.toLowerCase()
      ]
    ).toBe(18)
    expect(NETWORKS.mainnet.genesisTimestamp).toBe(mainnet.genesisTimestamp)
    expect(
      NETWORKS.mainnet.tokens[mainnet.contracts.usdfc.address.toLowerCase()]
    ).toBe(18)
  })
})
