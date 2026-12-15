import {
  createCidV1,
  DAG_PB_CODEC,
  formatCid,
  parseCid,
  RAW_CODEC,
} from '@filecoin-project/unixfs/cid'
import { encodeVarint } from '@filecoin-project/unixfs/varint'
import { tryFrom as synapseTryFrom } from '@filoz/synapse-core/piece'
import { describe, expect, it } from 'vitest'
import {
  parseIpfsRootCid,
  parsePieceCid,
  parseRetrievalCid,
} from '../src/cid.ts'
import { rows } from './helpers.ts'

const PIECE_MULTIHASH_CODE = 0x1011
const PIECE_HEX =
  '0x015591202586bdb70313ae7192454f8e556bf57b22b63b61a6313924334ed80f257e47291a377d351b3e'

/** Build a synthetic CIDv1 with the PieceCID v2 multihash from raw fields. */
function makePieceCid(
  paddingBytes: Uint8Array,
  height: number,
  rootLength = 32,
  codec = RAW_CODEC
): string {
  const digest = new Uint8Array(paddingBytes.length + 1 + rootLength)
  digest.set(paddingBytes, 0)
  digest[paddingBytes.length] = height
  return createCidV1(codec, digest, PIECE_MULTIHASH_CODE).toString()
}

const VALID_ZERO_PADDING = makePieceCid(encodeVarint(0n), 2)
const VALID_MAX_HEIGHT2_PADDING = makePieceCid(encodeVarint(127n), 2)
const VALID_MAX_HEIGHT3_PADDING = makePieceCid(encodeVarint(254n), 3)
const VALID_BASE58_PIECE = formatCid(parseCid(rows.piece.cid), 'base58btc')
const VALID_BASE36_PIECE = formatCid(parseCid(rows.piece.cid), 'base36')

const MALFORMED_PIECE_CIDS: [string, string][] = [
  ['wrong codec (dag-pb)', makePieceCid(encodeVarint(0n), 2, 32, DAG_PB_CODEC)],
  [
    'empty digest',
    createCidV1(RAW_CODEC, new Uint8Array(0), PIECE_MULTIHASH_CODE).toString(),
  ],
  ['truncated root (31 bytes)', makePieceCid(encodeVarint(0n), 2, 31)],
  ['extra trailing byte (33-byte root)', makePieceCid(encodeVarint(0n), 2, 33)],
  ['non-minimal padding varint', makePieceCid(new Uint8Array([0x80, 0x00]), 2)],
  ['10-byte padding varint', makePieceCid(encodeVarint(1n << 63n), 64)],
  ['height 0', makePieceCid(encodeVarint(0n), 0)],
  ['height 1', makePieceCid(encodeVarint(0n), 1)],
  ['excess padding for height 2', makePieceCid(encodeVarint(128n), 2)],
  ['excess padding for height 3', makePieceCid(encodeVarint(255n), 3)],
]

describe('parseRetrievalCid', () => {
  it('classifies PieceCID v2 as a piece', () => {
    expect(parseRetrievalCid(rows.piece.cid)).toEqual({
      kind: 'piece',
      cid: rows.piece.cid,
    })
    expect(parseRetrievalCid(VALID_BASE58_PIECE)).toEqual({
      kind: 'piece',
      cid: rows.piece.cid,
    })
  })

  it.each([
    [
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    ],
    [
      'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
      'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
    ],
    [
      'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
      'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34',
    ],
  ])('classifies %s as IPFS content, normalized to CIDv1', (input, cid) => {
    expect(parseRetrievalCid(input)).toEqual({ kind: 'ipfs', cid })
  })

  it.each([
    ['baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq', 'v2'],
    ['0x0155a0e40220', 'Expected a CID'],
    ['nope', 'Expected a CID'],
    ['', 'Expected a CID'],
  ])('rejects %s', (input, message) => {
    expect(() => parseRetrievalCid(input)).toThrow(message)
  })

  it.each(MALFORMED_PIECE_CIDS)(
    'rejects malformed PieceCID (%s)',
    (_label, input) => {
      expect(() => parseRetrievalCid(input)).toThrow('Invalid PieceCID')
    }
  )
})

describe('parsePieceCid', () => {
  it.each([
    rows.piece.cid,
    PIECE_HEX,
    `0x${PIECE_HEX.slice(2).toUpperCase()}`,
    VALID_BASE58_PIECE,
    VALID_BASE36_PIECE,
  ])('normalizes %s to the canonical string', (input) => {
    expect(parsePieceCid(input)).toBe(rows.piece.cid)
  })

  it.each([
    ['zero padding at height 2', VALID_ZERO_PADDING],
    ['exact capacity padding at height 2', VALID_MAX_HEIGHT2_PADDING],
    ['exact capacity padding at height 3', VALID_MAX_HEIGHT3_PADDING],
  ])('accepts valid PieceCID (%s)', (_label, input) => {
    expect(parsePieceCid(input)).toBe(input)
  })

  it.each([
    [
      'baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq',
      'Legacy v1 PieceCIDs are not supported, use v2',
    ],
    ['bafkzcibfq263', 'Expected a PieceCID v2'],
    [
      'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
      'Expected a PieceCID v2',
    ],
    ['notacid', 'Expected a PieceCID v2'],
    ['0x', 'Expected a PieceCID v2'],
    ['0x015', 'Expected a PieceCID v2'],
    [`0x${PIECE_HEX.slice(3)}`, 'Expected a PieceCID v2'],
    ['0x0155zz', 'Expected a PieceCID v2'],
    ['0x0155912025', 'Expected a PieceCID v2'],
  ])('rejects %s', (input, message) => {
    expect(() => parsePieceCid(input)).toThrow(message)
  })

  it.each(MALFORMED_PIECE_CIDS)(
    'rejects malformed PieceCID (%s)',
    (_label, input) => {
      expect(() => parsePieceCid(input)).toThrow('Expected a PieceCID v2')
    }
  )

  it('matches synapse-core tryFrom on valid and malformed PieceCIDs', () => {
    const validInputs = [
      rows.piece.cid,
      PIECE_HEX,
      VALID_ZERO_PADDING,
      VALID_MAX_HEIGHT2_PADDING,
      VALID_MAX_HEIGHT3_PADDING,
      VALID_BASE58_PIECE,
      VALID_BASE36_PIECE,
    ]
    for (const input of validInputs) {
      const expected = synapseTryFrom(input)
      expect(expected).not.toBeNull()
      expect(parsePieceCid(input)).toBe(expected?.toString())
    }
    for (const [, input] of MALFORMED_PIECE_CIDS) {
      expect(synapseTryFrom(input)).toBeNull()
      expect(() => parsePieceCid(input)).toThrow('Expected a PieceCID v2')
    }
  })
})

describe('parseIpfsRootCid', () => {
  it.each([
    [
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    ],
    [
      'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
      'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34',
    ],
    [
      'zdj7Wg2Qkk4mYgAkVU1kppfQ2sMGz5zPwERVpeWmxCQLDxVoC',
      'bafybeie5nqv6kd3qnfjupgvz34woh3oksc3iau6abmyajn7qvtf6d2ho34',
    ],
  ])('normalizes %s to a base32 CIDv1', (input, cid) => {
    expect(parseIpfsRootCid(input)).toBe(cid)
  })

  it.each([
    [rows.piece.cid, 'not a PieceCID'],
    [
      'baga6ea4seaqao7s73y24kcutaosvacpdjgfe5pw76ooefnyqw4ynr3d2y6x2mpq',
      'not a PieceCID',
    ],
    ['notacid', 'Expected a CID'],
    ['', 'Expected a CID'],
  ])('rejects %s', (input, message) => {
    expect(() => parseIpfsRootCid(input)).toThrow(message)
  })
})
