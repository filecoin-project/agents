import type { Network } from '../networks.ts'

/**
 * Lowercase a nullable address column. Some indexer tables store checksummed
 * addresses; responses always use lowercase.
 */
export function addr(value: string | null): string | null {
  return value?.toLowerCase() ?? null
}

/** Lowercase an address column, using `''` for null (see {@link addr}). */
export function reqAddr(value: string | null): string {
  return (value ?? '').toLowerCase()
}

/** Latest Unix time in seconds that a JavaScript `Date` can hold. */
const MAX_DATE_SECONDS = 8_640_000_000_000n

/**
 * ISO 8601 time of a Unix time in seconds, or `null` past the range of a
 * JavaScript `Date` (the year 275760).
 *
 * @see https://tc39.es/ecma262/#sec-time-values-and-time-range
 */
export function isoTime(seconds: bigint): string | null {
  if (seconds > MAX_DATE_SECONDS) return null
  return new Date(Number(seconds) * 1000).toISOString()
}

/**
 * ISO 8601 time of a block. Filecoin epochs are exactly 30 seconds from
 * genesis.
 *
 * @see https://spec.filecoin.io/#section-glossary.epoch
 */
export function blockTime(network: Network, block: string | number): string {
  const seconds = network.genesisTimestamp + Number(block) * 30
  return new Date(seconds * 1000).toISOString()
}

/**
 * ISO 8601 time of a SessionKeyRegistry expiry, a Unix time stored as a
 * decimal string. `null` only when the expiry is 0, which means revoked. An
 * expiry past the range of {@link isoTime}, such as `type(uint256).max`, is
 * capped at the latest time a JavaScript `Date` can hold,
 * `+275760-09-13T00:00:00.000Z`.
 */
export function expiryTime(expiry: string): string | null {
  if (expiry === '0') return null
  const seconds = BigInt(expiry)
  return isoTime(seconds > MAX_DATE_SECONDS ? MAX_DATE_SECONDS : seconds)
}

/**
 * Decimals of a payment token from the network's `tokens`, or `null` when
 * the API doesn't know the token.
 */
export function tokenDecimals(network: Network, token: string): number | null {
  return network.tokens[token.toLowerCase()] ?? null
}

/**
 * Divide a base-unit `bigint` by `10 ** decimals` and format it as an exact
 * decimal string with no trailing fractional zeros.
 *
 * @see https://github.com/wevm/viem/blob/main/src/utils/unit/formatUnits.ts
 */
export function formatUnits(value: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new RangeError(
      `Expected a non-negative integer for decimals, got ${decimals}`
    )
  }
  let display = value.toString()
  const negative = display.startsWith('-')
  if (negative) display = display.slice(1)
  display = display.padStart(decimals, '0')
  const split = display.length - decimals
  const integer = display.slice(0, split)
  let end = display.length
  while (end > split && display.charCodeAt(end - 1) === 48) end--
  const fraction = display.slice(split, end)
  return `${negative ? '-' : ''}${integer || '0'}${fraction ? `.${fraction}` : ''}`
}

/**
 * Format a base-unit amount as an exact decimal string in token units, such
 * as `0.312` for 312000000000000000 USDFC base units. With `decimals` null,
 * return the base units unchanged.
 */
export function amount(value: string, decimals: number | null): string {
  return decimals === null ? value : formatUnits(BigInt(value), decimals)
}
