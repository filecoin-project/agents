import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatUsdfcShort, shortenUsdfc } from '../src/usdfc.ts'

test('formatUsdfcShort rounds to four decimals for sentences', () => {
  assert.equal(formatUsdfcShort(120000000432000000n), '0.12')
  assert.equal(formatUsdfcShort(620000000000000000n), '0.62')
  assert.equal(formatUsdfcShort(1503284999999999999n), '1.5033')
  assert.equal(formatUsdfcShort(1n), '<0.0001')
  assert.equal(formatUsdfcShort(0n), '0')
})

test('shortenUsdfc rounds a decimal string the same way', () => {
  assert.equal(shortenUsdfc('0.240000012414602679'), '0.24')
  assert.equal(shortenUsdfc('0.000000000000000001'), '<0.0001')
})
