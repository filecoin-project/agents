/**
 * Lightweight secp256k1 private-key-to-address helper backed by viem's
 * `privateKeyToAddress`, avoiding `privateKeyToAccount` (and its transaction
 * serialization / ABI encoding graph) when only the Ethereum address is needed.
 *
 * @module
 */

import type { Address } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { isValidPrivateKey } from './bytes.ts'

/**
 * The EIP-55 checksummed Ethereum address of a valid secp256k1 private key, or
 * undefined for anything else (including zero or scalars at or past the curve
 * order). Checks format and curve order first so viem's errors never repeat a
 * secret.
 *
 * @param key - The candidate private key.
 */
export function addressOf(key: string): Address | undefined {
  if (!isValidPrivateKey(key)) return undefined
  try {
    return privateKeyToAddress(key)
  } catch {
    return undefined
  }
}
