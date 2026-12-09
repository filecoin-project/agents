import { formatUnits, parseUnits } from 'viem'

/** Decimals of the USDFC token. */
const USDFC_DECIMALS = 18

/** Format a USDFC base-unit amount as a decimal string. */
export function formatUsdfc(value: bigint): string {
  return formatUnits(value, USDFC_DECIMALS)
}

/** Decimals {@link formatUsdfcShort} keeps. */
const SHORT_DECIMALS = 4

/**
 * Format a USDFC base-unit amount for a sentence, rounded to four decimals,
 * such as `0.12`. An amount that rounds to zero but isn't zero is `<0.0001`,
 * or `-<0.0001` below zero. JSON fields keep the exact {@link formatUsdfc}
 * value.
 */
export function formatUsdfcShort(value: bigint): string {
  if (value < 0n) return `-${formatUsdfcShort(-value)}`
  const unit = 10n ** BigInt(USDFC_DECIMALS - SHORT_DECIMALS)
  const rounded = (value + unit / 2n) / unit
  if (rounded === 0n && value > 0n) return '<0.0001'
  return formatUnits(rounded, SHORT_DECIMALS)
}

/**
 * Shorten a {@link formatUsdfc} decimal string the way
 * {@link formatUsdfcShort} rounds base units, for human output built from
 * JSON fields.
 */
export function shortenUsdfc(decimal: string): string {
  return formatUsdfcShort(parseUnits(decimal, USDFC_DECIMALS))
}
