/**
 * PieceCIDs: what a PieceCID v2 says about its piece, and the DNS label a
 * piece gets on this gateway.
 *
 * A PieceCID v2 is a CIDv1 with the raw codec and the
 * `fr32-sha2-256-trunc254-padded-binary-tree` multihash. Its digest holds
 * the padding as a varint, the height of the tree in one byte, and the
 * 32-byte root. Padding and height together give the exact size of the
 * piece's bytes, so a download can be checked to the byte.
 *
 * @see https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0069.md
 * @module
 */

import { base36 } from 'multiformats/bases/base36'
import { CID } from 'multiformats/cid'
import { create as createDigest } from 'multiformats/hashes/digest'

/** The multihash code of `fr32-sha2-256-trunc254-padded-binary-tree`, which a PieceCID v2 uses. */
export const PIECE_MULTIHASH = 0x1011
/** The raw codec, which a PieceCID v2 uses. */
const RAW = 0x55
/** The codec of a legacy PieceCID v1: `fil-commitment-unsealed`. */
const FIL_COMMITMENT_UNSEALED = 0xf101
/** The multihash code of a legacy PieceCID v1: `sha2-256-trunc254-padded`. */
const SHA2_256_TRUNC254_PADDED = 0x1012
/** Bytes of the root in a digest. */
const ROOT_BYTES = 32
/** The most characters of one DNS label. */
const MAX_LABEL = 63
/** The tallest tree whose sizes are exact as JavaScript numbers: a piece of 2^52 bytes. */
const MAX_HEIGHT = 47

/** What a PieceCID v2 says about its piece. */
export interface Piece {
  /** The PieceCID v2. */
  cid: CID
  /** The exact size of the piece's bytes, without padding. */
  size: number
  /** The zero bytes the hasher added after the piece's bytes. */
  padding: number
  /** The height of the commitment tree. */
  height: number
}

/** A storage provider's number in the Filecoin API, as `?provider=` can carry it. */
export const PROVIDER_ID = /^\d{1,20}$/

/** Read an unsigned varint. Returns the value and its length, or `undefined` when it is not minimal or too long. */
function readVarint(
  bytes: Uint8Array
): [value: number, length: number] | undefined {
  let value = 0
  for (let index = 0; index < 8; index++) {
    const byte = bytes[index]
    if (byte == null) return undefined
    value += (byte & 0x7f) * 2 ** (7 * index)
    if ((byte & 0x80) === 0)
      // A final zero byte after the first is a longer spelling of the same number.
      return index > 0 && byte === 0 ? undefined : [value, index + 1]
  }
  return undefined
}

/** What a digest of the piece multihash says, or `undefined` when it is not well formed. */
function readDigest(digest: Uint8Array): Omit<Piece, 'cid'> | undefined {
  const padding = readVarint(digest)
  if (padding == null) return undefined
  const [zeros, length] = padding
  if (digest.length !== length + 1 + ROOT_BYTES) return undefined
  const height = digest[length] as number
  if (height > MAX_HEIGHT) return undefined
  // A tree of this height covers 32 * 2^height bytes after Fr32 padding, which turns every 127 bytes into 128.
  const capacity = (2 ** height * 32 * 127) / 128
  if (!Number.isInteger(capacity) || zeros >= capacity) return undefined
  // FRC-0069: the height is the smallest that holds the data, so a taller tree is not half padding.
  if (height > 2 && zeros >= capacity / 2) return undefined
  return { size: capacity - zeros, padding: zeros, height }
}

/**
 * Read a CID as a PieceCID v2, or return `undefined` for any other CID.
 *
 * @param cid - The CID.
 */
export function parsePiece(cid: CID): Piece | undefined {
  if (
    cid.version !== 1 ||
    cid.code !== RAW ||
    cid.multihash.code !== PIECE_MULTIHASH
  )
    return undefined
  const read = readDigest(cid.multihash.digest)
  return read == null ? undefined : { cid, ...read }
}

/**
 * Whether a CID is a legacy PieceCID v1 (`baga6ea4seaq…`). It names the
 * padded piece and not the size of the bytes, so a download cannot be
 * checked against it to the byte.
 *
 * @param cid - The CID.
 */
export function isLegacyPiece(cid: CID): boolean {
  return (
    cid.code === FIL_COMMITMENT_UNSEALED &&
    cid.multihash.code === SHA2_256_TRUNC254_PADDED
  )
}

/** What the gateway says about a legacy PieceCID v1. */
export const LEGACY_PIECE_MESSAGE =
  'This is a legacy PieceCID v1. It does not carry the size of the data, so the bytes cannot be checked exactly. Use the PieceCID v2, which starts with bafkzcib.'

/** What the gateway says about a `/piece/` address that names no PieceCID v2. */
export const BAD_PIECE_ADDRESS_MESSAGE =
  'This address names no PieceCID v2. A PieceCID v2 starts with bafkzcib.'

/** What the gateway says about an `/ipfs/` address that names no CID. */
export const BAD_CID_ADDRESS_MESSAGE =
  'This address names no CID. A CID starts with bafy, bafk, or Qm.'

/** What the gateway says about a piece that is too large for an address of its own. */
export const LARGE_PIECE_ADDRESS_MESSAGE =
  'This piece is too large for a subdomain, so the gateway has no address for it.'

/**
 * The DNS label of a piece: `p` and the multihash digest in base36. A
 * PieceCID v2 is 64 characters or more in any base, one too many for a
 * label. The digest alone fits, and the rest of the CID is the same for
 * every piece. No CID label starts with `p`, and no DNSLink label is
 * without a hyphen, so the three kinds of host cannot be mixed up.
 *
 * @param cid - A PieceCID v2.
 * @returns The label, or `undefined` for another CID or a piece too large for a label.
 */
export function pieceLabel(cid: CID): string | undefined {
  if (parsePiece(cid) == null) return undefined
  const label = `p${base36.baseEncode(cid.multihash.digest)}`
  return label.length <= MAX_LABEL ? label : undefined
}

/**
 * The PieceCID v2 of a label that {@link pieceLabel} wrote, or `undefined`
 * for any other label. Only the one spelling of a piece is read, so a piece
 * has one origin.
 *
 * @param label - The first label of a host, in lowercase.
 */
export function parsePieceLabel(label: string): CID | undefined {
  if (!/^p[0-9a-z]+$/.test(label) || label.length > MAX_LABEL) return undefined
  let digest: Uint8Array
  try {
    digest = base36.baseDecode(label.slice(1))
  } catch {
    return undefined
  }
  if (readDigest(digest) == null) return undefined
  const cid = CID.createV1(RAW, createDigest(PIECE_MULTIHASH, digest))
  return pieceLabel(cid) === label ? cid : undefined
}

/**
 * The URL of a piece's own origin.
 *
 * @param cid - A PieceCID v2.
 * @param base - The gateway's host, such as `filecoin.page`.
 * @param protocol - `https:` or `http:`.
 * @param rest - The path, query, and fragment, starting with `/`.
 * @throws {RangeError} When the CID is no PieceCID v2, or the piece is too large for a subdomain.
 */
export function pieceUrl(
  cid: CID,
  base: string,
  protocol: string,
  rest = '/'
): string {
  const label = pieceLabel(cid)
  if (label == null)
    throw new RangeError('The piece is too large for a subdomain')
  return `${protocol}//${label}.${base}${rest}`
}
