/**
 * Checks that both inner CAR readers share: a block against its CID, a CAR
 * section's varint, and the wrapper's one entry. Errors name no entry and no
 * CID.
 *
 * @module
 */

import { CarError } from '@filecoin-project/car/errors'
import { decodeCarHeaderBody } from '@filecoin-project/car/header'
import { readCarVarint } from '@filecoin-project/car/section'
import {
  SHA256_CODE,
  verifyBlock as verifyUnixfsBlock,
} from '@filecoin-project/unixfs/cid'
import { UnixFSError } from '@filecoin-project/unixfs/errors'
import { CID } from 'multiformats/cid'
import { type CarLayout, carHeader } from '../car/layout.ts'
import { equalBytes } from './bytes.ts'
import { InnerCarError } from './error-classes.ts'

/**
 * The most bytes a CAR header may take, its varint included. The profile's
 * header, one CIDv1 root with a sha2-256 digest, takes 59, so a reader never
 * decodes a large one.
 */
export const MAX_CAR_HEADER_BYTES = 128

/**
 * The inner CAR's root, from its whole header, `varintLength` bytes of
 * varint and then the CBOR. Both readers use it, so they refuse the same
 * headers with the same codes.
 *
 * @param bytes - The header, varint included, no longer than {@link MAX_CAR_HEADER_BYTES}.
 * @param varintLength - The varint's length.
 * @throws {InnerCarError} `bad-version` for anything but a CARv1, `bad-roots` for anything but one root, and `not-metadata-first` for bytes that aren't a CBOR map, or aren't the header the profile writes byte for byte.
 */
export function parseCarHeader(bytes: Uint8Array, varintLength: number): CID {
  const notTheProfiles = (): InnerCarError =>
    new InnerCarError(
      'not-metadata-first',
      'The inner CAR header is not the one the profile writes'
    )
  let roots: readonly { readonly bytes: Uint8Array }[]
  try {
    roots = decodeCarHeaderBody(bytes.subarray(varintLength)).roots
  } catch (error) {
    if (error instanceof CarError && error.code === 'unsupported-version') {
      throw new InnerCarError('bad-version', 'The inner CAR is not a CARv1')
    }
    throw notTheProfiles()
  }
  const first = roots[0]
  if (roots.length !== 1 || first === undefined) {
    throw new InnerCarError(
      'bad-roots',
      `The inner CAR must have exactly one root, not ${roots.length}`
    )
  }
  const root = CID.decode(first.bytes)
  // The header the profile writes, byte for byte, as `@ipld/car` writes it: no other key, canonical CBOR, so the offsets that follow are right.
  if (!equalBytes(bytes, carHeader(root))) throw notTheProfiles()
  return root
}

/**
 * Refuse a CAR header longer than the profile's before reading it: over the
 * metadata budget as `layout-limit`, else over {@link MAX_CAR_HEADER_BYTES}
 * as `not-metadata-first`.
 *
 * @param length - The header's length, varint included.
 * @param maxBytes - The metadata budget.
 */
export function checkHeaderLength(length: number, maxBytes: number): void {
  if (length > maxBytes)
    throw new InnerCarError(
      'layout-limit',
      `The inner CAR's metadata is over ${maxBytes} bytes`
    )
  if (length > MAX_CAR_HEADER_BYTES)
    throw new InnerCarError(
      'not-metadata-first',
      'The inner CAR header is not the one the profile writes'
    )
}

/**
 * Check a block against its CID: sha2-256 only, as the profile writes.
 *
 * @param cid - The block's CID.
 * @param bytes - The block's bytes.
 * @throws {InnerCarError} `bad-hash` or `block-mismatch`.
 */
export async function verifyBlock(cid: CID, bytes: Uint8Array): Promise<void> {
  if (cid.multihash.code !== SHA256_CODE) {
    throw new InnerCarError(
      'bad-hash',
      'The inner CAR holds a block with another hash than sha2-256'
    )
  }
  try {
    await verifyUnixfsBlock(cid, bytes)
  } catch (error) {
    if (error instanceof UnixFSError && error.code === 'block-mismatch') {
      throw new InnerCarError(
        'block-mismatch',
        'An inner CAR block does not match its CID'
      )
    }
    throw error
  }
}

/**
 * The unsigned varint at `pos`: its value and its length in bytes, or
 * undefined when `bytes` ends inside it. A CAR section never needs more than
 * 8 bytes of varint. Like the spec, it refuses an encoding longer than the
 * value needs, so a reader that compares bytes and one that reads values
 * accept the same CARs.
 *
 * @param bytes - The bytes to read.
 * @param pos - Where the varint starts.
 * @throws {InnerCarError} `truncated` for a varint longer than 8 bytes, one not in its shortest form, or a value past `Number.MAX_SAFE_INTEGER`.
 * @see https://github.com/multiformats/unsigned-varint
 */
export function readVarint(
  bytes: Uint8Array,
  pos: number
): [value: number, length: number] | undefined {
  try {
    return readCarVarint(bytes, pos)
  } catch {
    throw new InnerCarError('truncated', 'The inner CAR is malformed')
  }
}

/**
 * The wrapper's one entry: its name, and whether it is a file or a directory.
 *
 * @param lay - The inner CAR's layout.
 * @throws {InnerCarError} `not-one-entry` when the wrapper holds no entry or several.
 */
export function wrappedEntry(lay: CarLayout): {
  name: string
  kind: 'file' | 'directory'
} {
  const tops = new Set(
    [...lay.dirs, ...lay.files.keys()].map((path) => path.split('/')[0])
  )
  const [name] = tops
  if (tops.size !== 1 || name == null) {
    throw new InnerCarError(
      'not-one-entry',
      `The wrapper must hold exactly one entry, not ${tops.size}`
    )
  }
  return { name, kind: lay.files.has(name) ? 'file' : 'directory' }
}
