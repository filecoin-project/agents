/**
 * Keysmith format 1 detection, isolated from `group-key.ts` so callers that
 * only need to recognize legacy Keysmith 0.1.0 errors don't pull in `viem`.
 *
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#errors
 * @module
 */

import { KeysmithError } from '@filoz/keysmith'

/** The refusal of format 1 data, in this package's words, so a resolver's error text never reaches the user. */
const FORMAT_1_MESSAGE =
  'keysmith 0.1.0 (format 1) data is not supported: this upload, Grant, or link uses Keysmith 0.1.0 (filecoin-pin 2.3 or 2.4)'

/**
 * A message for Keysmith's refusal of format 1 data (Keysmith 0.1.0,
 * filecoin-pin 2.3 and 2.4), if `error` or one of its causes is a
 * `KeysmithError` with code `format-1`. Callers show it as it is rather than
 * a generic "not ours" or "corrupted".
 *
 * @param error - Any thrown value.
 * @see https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith#errors
 */
export function format1Message(error: unknown): string | undefined {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e instanceof KeysmithError && e.code === 'format-1')
      return FORMAT_1_MESSAGE
  }
  return undefined
}
