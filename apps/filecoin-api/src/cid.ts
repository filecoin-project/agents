import {
  type Cid,
  decodeCid,
  parseCid,
  RAW_CODEC,
  toCidV1,
} from '@filecoin-project/unixfs/cid'
import { readMinimalVarint } from '@filecoin-project/unixfs/varint'

/** `fil-commitment-unsealed` codec of legacy v1 PieceCIDs (`baga…`). */
const LEGACY_PIECE_CODEC = 0xf101

/**
 * `fr32-sha2-256-trunc254-padded-binary-tree` multihash code for FRC-0069
 * PieceCID v2.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 * @see https://github.com/multiformats/multicodec/blob/master/table.csv
 */
const PIECE_MULTIHASH_CODE = 0x1011

/** Byte length of the FRC-0069 tree height field. */
const HEIGHT_SIZE = 1

/** Byte length of the FRC-0069 32-byte CommP root digest. */
const ROOT_SIZE = 32

/** Minimum valid FRC-0069 binary tree height (4 leaves / 127 unpadded bytes). */
const MIN_PIECE_HEIGHT = 2

/** Maximum byte length of a multiformats unsigned varint (63 bits). */
const MAX_VARINT_BYTES = 9

/** Unpadded payload capacity in bytes of one Fr32 quad (`4 * 254 / 8`). */
const PADDED_BYTES_PER_QUAD = 127n

/**
 * A CID accepted by the retrieval route: a PieceCID v2 or any IPFS CID, such
 * as a folder root or a block inside it, normalized to its canonical base32
 * CIDv1 string.
 */
export interface RetrievalCid {
  kind: 'piece' | 'ipfs'
  cid: string
}

/**
 * Convert an ASCII hex character code to its 4-bit value, or `-1` if it is
 * not in `[0-9a-fA-F]`.
 */
function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return -1
}

/**
 * Decode a `0x`-prefixed, even-length hex string into bytes, returning `null`
 * for empty `0x`, odd lengths, or non-hex characters.
 */
function parseHexBytes(value: string): Uint8Array | null {
  if (value.length < 4 || value.length % 2 !== 0 || !value.startsWith('0x')) {
    return null
  }
  const bytes = new Uint8Array((value.length - 2) / 2)
  for (let i = 2, j = 0; i < value.length; i += 2, j++) {
    const hi = hexNibble(value.charCodeAt(i))
    const lo = hexNibble(value.charCodeAt(i + 1))
    if (hi < 0 || lo < 0) return null
    bytes[j] = (hi << 4) | lo
  }
  return bytes
}

/**
 * Validate a decoded CID against FRC-0069 PieceCID v2 rules: CIDv1, `raw`
 * codec (`0x55`), `fr32-sha2-256-trunc254-padded-binary-tree` multihash
 * (`0x1011`), digest consisting of a minimal padding varint + 1-byte height +
 * 32-byte root, `height >= 2`, and `unpaddedSize >= 0`.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 */
function isValidPieceCid(cid: Cid): boolean {
  if (
    cid.version !== 1 ||
    cid.code !== RAW_CODEC ||
    cid.multihash.code !== PIECE_MULTIHASH_CODE
  ) {
    return false
  }
  const { digest } = cid.multihash
  let padding: bigint
  let paddingLength: number
  try {
    ;[padding, paddingLength] = readMinimalVarint(digest, 0)
  } catch {
    return false
  }
  if (paddingLength > MAX_VARINT_BYTES) return false
  if (digest.length !== paddingLength + HEIGHT_SIZE + ROOT_SIZE) return false
  const height = digest[paddingLength] as number
  if (height < MIN_PIECE_HEIGHT) return false
  const capacity = (1n << BigInt(height - 2)) * PADDED_BYTES_PER_QUAD
  return padding <= capacity
}

/**
 * Classify a CID string by its codec and multihash. PieceCIDs (raw codec with
 * the fr32-sha2-256-trunc254-padded-binary-tree multihash) are validated
 * against FRC-0069; any other CID is treated as IPFS content. Throws a
 * `RangeError` for strings that are not CIDs and for legacy v1 PieceCIDs,
 * which the indexer does not store.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 * @see https://github.com/multiformats/multicodec/blob/master/table.csv
 */
export function parseRetrievalCid(value: string): RetrievalCid {
  let cid: Cid
  try {
    cid = parseCid(value)
  } catch {
    throw new RangeError('Expected a CID')
  }
  if (cid.code === LEGACY_PIECE_CODEC) {
    throw new RangeError('Legacy v1 PieceCIDs are not supported, use v2')
  }
  if (cid.multihash.code === PIECE_MULTIHASH_CODE) {
    if (!isValidPieceCid(cid)) throw new RangeError('Invalid PieceCID')
    return { kind: 'piece', cid: cid.toString() }
  }
  return { kind: 'ipfs', cid: toCidV1(cid).toString() }
}

/**
 * Parse an IPFS root CID and return its base32 CIDv1 string, the form in
 * which the indexer stores the `ipfsRootCID` piece metadata, so CIDv0 and
 * other bases of the same root match. Throws a `RangeError` for strings that
 * are not CIDs and for PieceCIDs, which `ipfsRootCID` never holds.
 *
 * @see https://github.com/multiformats/cid#cidv0
 */
export function parseIpfsRootCid(value: string): string {
  let cid: Cid
  try {
    cid = parseCid(value)
  } catch {
    throw new RangeError('Expected a CID')
  }
  if (
    cid.code === LEGACY_PIECE_CODEC ||
    cid.multihash.code === PIECE_MULTIHASH_CODE
  ) {
    throw new RangeError('Expected an IPFS root CID, not a PieceCID')
  }
  return toCidV1(cid).toString()
}

/**
 * Parse a PieceCID v2 given as a multibase string or `0x` hex bytes and
 * return its canonical base32 string, the form the indexer stores. Throws a
 * `RangeError` for legacy v1 PieceCIDs and for anything else.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 */
export function parsePieceCid(value: string): string {
  let cid: Cid
  try {
    if (value.startsWith('0x')) {
      const bytes = parseHexBytes(value)
      if (!bytes) throw new RangeError('Expected a PieceCID v2')
      cid = decodeCid(bytes)
    } else {
      cid = parseCid(value)
    }
  } catch {
    throw new RangeError('Expected a PieceCID v2')
  }
  if (isValidPieceCid(cid)) return cid.toString()
  if (cid.code === LEGACY_PIECE_CODEC) {
    throw new RangeError('Legacy v1 PieceCIDs are not supported, use v2')
  }
  throw new RangeError('Expected a PieceCID v2')
}
