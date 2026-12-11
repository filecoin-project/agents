import { type Cid, parseCid, toCidV1 } from '@filecoin-project/unixfs/cid'
import {
  MULTIHASH_CODE as PIECE_MULTIHASH_CODE,
  tryFrom as tryPieceCid,
} from '@filoz/synapse-core/piece'

/** `fil-commitment-unsealed` codec of legacy v1 PieceCIDs (`baga…`). */
const LEGACY_PIECE_CODEC = 0xf101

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
 * Classify a CID string by its codec and multihash. PieceCIDs (raw codec with
 * the fr32-sha2-256-trunc254-padded-binary-tree multihash) are validated with
 * synapse-core; any other CID is treated as IPFS content. Throws a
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
    const piece = tryPieceCid(cid.bytes)
    if (!piece) throw new RangeError('Invalid PieceCID')
    return { kind: 'piece', cid: piece.toString() }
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
  const piece = tryPieceCid(value)
  if (piece) return piece.toString()
  let legacy = false
  try {
    legacy = parseCid(value).code === LEGACY_PIECE_CODEC
  } catch {
    // Not a CID either; fall through to the generic message.
  }
  if (legacy) {
    throw new RangeError('Legacy v1 PieceCIDs are not supported, use v2')
  }
  throw new RangeError('Expected a PieceCID v2')
}
