/**
 * Strict DAG-PB (`0x70`) encoder and decoder following the IPLD DAG-PB spec.
 *
 * Uses strict 64-bit varints (so `Tsize` preserves full `uint64` precision as
 * `bigint`), strict UTF-8 without BOM stripping (preserving leading U+FEFF),
 * canonical link sorting by UTF-8 name bytes, and canonical `links-first`
 * encoding.
 *
 * @see https://ipld.io/specs/codecs/dag-pb/spec/
 * @module
 */

import type { ProtoReader } from 'iso-protobuf'
import {
  type Cid,
  type CidInput,
  decodeCid,
  isValidatedCid,
  toCidBytes,
} from './cid.ts'
import { UnixFSError } from './errors.ts'
import { toUint64, varintLength, writeVarintFast } from './varint.ts'
import {
  createProtoReader,
  encodeUtf8,
  mapProtobufError,
  utf8ByteLength,
  WireType,
} from './wire.ts'

/** A decoded link inside a DAG-PB node. */
export interface PBLink {
  /** Target CID of the link (field 1). */
  hash: Cid
  /** Optional UTF-8 entry name (field 2). */
  name?: string | undefined
  /** Optional cumulative DAG size in bytes (field 3, full uint64). */
  tsize?: bigint | undefined
}

/** A decoded DAG-PB node. */
export interface PBNode {
  /** Optional opaque payload bytes (field 1), typically encoded UnixFS `Data`. */
  data?: Uint8Array | undefined
  /** Links to child blocks (field 2). */
  links: PBLink[]
}

/** Input link accepted by {@link encodeDagPb}. */
export interface PBLinkInput {
  /** Target CID bytes or CID object (field 1). */
  hash: CidInput
  /** Optional UTF-8 entry name (field 2). */
  name?: string | undefined
  /** Optional cumulative DAG size in bytes (field 3). */
  tsize?: bigint | number | undefined
}

/** Input node accepted by {@link encodeDagPb}. */
export interface PBNodeInput {
  /** Optional payload bytes (field 1). */
  data?: Uint8Array | undefined
  /** Links to child blocks (field 2). */
  links?: readonly PBLinkInput[] | undefined
}

/** Options for {@link encodeDagPb}. */
export interface EncodeDagPbOptions {
  /**
   * Sort links in canonical UTF-8 byte order of `name` before encoding.
   * Defaults to `true` (stable sort preserves order for equal names such as
   * file chunk links with `name: ''`).
   */
  sortLinks?: boolean | undefined
}

const EMPTY_BYTES = new Uint8Array(0)

/**
 * Compare two UTF-8 byte sequences lexicographically, matching the DAG-PB
 * canonical link order.
 */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  if (a === b) return 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = (a[i] as number) - (b[i] as number)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

function decodeLink(reader: ProtoReader, linkEnd: number): PBLink {
  let hash: Cid | undefined
  let name: string | undefined
  let tsize: bigint | undefined

  const savedEnd = reader.end
  reader.end = linkEnd
  try {
    while (reader.pos < linkEnd) {
      const tag = reader.readTag()
      const field = tag >>> 3
      const wire = tag & 7
      if (field === 1) {
        if (hash !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBLink has a duplicate Hash field'
          )
        }
        if (wire !== WireType.Bytes) {
          throw new UnixFSError(
            'invalid-wire-type',
            `PBLink Hash requires wire type 2, got ${wire}`
          )
        }
        if (name !== undefined || tsize !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBLink Hash must precede Name and Tsize'
          )
        }
        hash = decodeCid(reader.bytes())
      } else if (field === 2) {
        if (name !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBLink has a duplicate Name field'
          )
        }
        if (wire !== WireType.Bytes) {
          throw new UnixFSError(
            'invalid-wire-type',
            `PBLink Name requires wire type 2, got ${wire}`
          )
        }
        if (tsize !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBLink Name must precede Tsize'
          )
        }
        name = reader.string()
      } else if (field === 3) {
        if (tsize !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBLink has a duplicate Tsize field'
          )
        }
        if (wire !== WireType.Varint) {
          throw new UnixFSError(
            'invalid-wire-type',
            `PBLink Tsize requires wire type 0, got ${wire}`
          )
        }
        tsize = reader.uint64()
      } else {
        throw new UnixFSError(
          'invalid-dag-pb',
          `PBLink has unexpected field number ${field}`
        )
      }
    }
  } finally {
    reader.end = savedEnd
  }

  if (hash === undefined) {
    throw new UnixFSError('invalid-dag-pb', 'PBLink is missing required Hash')
  }

  const out: PBLink = { hash }
  if (name !== undefined) out.name = name
  if (tsize !== undefined) out.tsize = tsize
  return out
}

/**
 * Decode a DAG-PB (`0x70`) block.
 *
 * Enforces IPLD DAG-PB framing rules: only fields 1 (`Data`) and 2 (`Links`),
 * no duplicate `Data`, no interleaved `Links`/`Data`/`Links`, strict `PBLink`
 * field ordering (`Hash`, `Name`, `Tsize`), valid CID in every `Hash`, and
 * strict UTF-8 without BOM stripping in every `Name`.
 *
 * @param bytes - Encoded DAG-PB block bytes.
 * @throws {UnixFSError} If the block violates DAG-PB framing, CID, varint, or UTF-8 rules.
 */
export function decodeDagPb(bytes: Uint8Array): PBNode {
  let data: Uint8Array | undefined
  const links: PBLink[] = []
  let linksBeforeData = false

  const reader = createProtoReader(bytes)
  try {
    while (reader.pos < bytes.length) {
      const tag = reader.readTag()
      const field = tag >>> 3
      const wire = tag & 7
      if (wire !== WireType.Bytes) {
        throw new UnixFSError(
          'invalid-wire-type',
          `PBNode field ${field} requires wire type 2, got ${wire}`
        )
      }
      if (field === 1) {
        if (data !== undefined) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBNode has a duplicate Data field'
          )
        }
        data = reader.bytes()
        if (links.length > 0) linksBeforeData = true
      } else if (field === 2) {
        if (linksBeforeData) {
          throw new UnixFSError(
            'invalid-dag-pb',
            'PBNode cannot interleave Links before and after Data'
          )
        }
        const linkBytes = reader.bytes()
        const linkEnd = reader.pos
        reader.pos = linkEnd - linkBytes.length
        links.push(decodeLink(reader, linkEnd))
      } else {
        throw new UnixFSError(
          'invalid-dag-pb',
          `PBNode has unexpected field number ${field}`
        )
      }
    }
  } catch (error) {
    mapProtobufError(error)
  }

  return data === undefined ? { links } : { data, links }
}

/** Compute the serialized byte length of a `PBLink` message body. */
function dagPbLinkInnerLength(
  cidByteLength: number,
  nameByteLength: number | undefined,
  tsize: bigint | undefined
): number {
  let inner = 1 + varintLength(cidByteLength) + cidByteLength
  if (nameByteLength !== undefined) {
    inner += 1 + varintLength(nameByteLength) + nameByteLength
  }
  if (tsize !== undefined) {
    inner += 1 + varintLength(tsize)
  }
  return inner
}

/**
 * Compute the exact serialized byte length of a DAG-PB node without
 * allocating.
 *
 * @param node - DAG-PB node fields.
 */
export function dagPbEncodedLength(node: PBNodeInput): number {
  let total = 0
  if (node.data !== undefined) {
    total += 1 + varintLength(node.data.length) + node.data.length
  }
  if (node.links !== undefined) {
    for (const link of node.links) {
      const hash = toCidBytes(link.hash)
      const inner = dagPbLinkInnerLength(
        hash.length,
        link.name === undefined ? undefined : utf8ByteLength(link.name),
        link.tsize === undefined ? undefined : toUint64(link.tsize, 'Tsize')
      )
      total += 1 + varintLength(inner) + inner
    }
  }
  return total
}

interface PreparedLink {
  hash: Uint8Array
  nameBytes: Uint8Array | undefined
  tsize: bigint | undefined
  innerLen: number
}

/**
 * Encode a DAG-PB (`0x70`) node into canonical protobuf bytes.
 *
 * @param node - Node data and links.
 * @param options - Field order and link sorting options.
 * @throws {UnixFSError | RangeError} If a link has an empty CID or invalid `tsize`.
 */
export function encodeDagPb(
  node: PBNodeInput,
  options: EncodeDagPbOptions = {}
): Uint8Array {
  const sortLinks = options.sortLinks ?? true

  const rawLinks = node.links ?? []
  const linkCount = rawLinks.length
  const prepared: PreparedLink[] = new Array(linkCount)

  let total = 0
  if (node.data !== undefined) {
    total += 1 + varintLength(node.data.length) + node.data.length
  }

  let prevSortKey: Uint8Array = EMPTY_BYTES
  let needsSort = false

  for (let i = 0; i < linkCount; i++) {
    const link = rawLinks[i] as PBLinkInput
    const hash = toCidBytes(link.hash)
    // Validate CID framing so encodeDagPb cannot emit a link that decodeDagPb rejects.
    if (!isValidatedCid(link.hash)) {
      decodeCid(hash)
    }
    const nameBytes =
      link.name === undefined
        ? undefined
        : link.name.length === 0
          ? EMPTY_BYTES
          : encodeUtf8(link.name)
    const tsize =
      link.tsize === undefined ? undefined : toUint64(link.tsize, 'Tsize')
    const innerLen = dagPbLinkInnerLength(hash.length, nameBytes?.length, tsize)
    total += 1 + varintLength(innerLen) + innerLen
    prepared[i] = { hash, nameBytes, tsize, innerLen }

    const sortKey = nameBytes ?? EMPTY_BYTES
    if (i > 0 && !needsSort && compareBytes(prevSortKey, sortKey) > 0) {
      if (!sortLinks) {
        throw new UnixFSError(
          'invalid-dag-pb',
          'DAG-PB links must be sorted in ascending UTF-8 byte order'
        )
      }
      needsSort = true
    }
    prevSortKey = sortKey
  }

  if (needsSort) {
    prepared.sort((a, b) =>
      compareBytes(a.nameBytes ?? EMPTY_BYTES, b.nameBytes ?? EMPTY_BYTES)
    )
  }

  const out = new Uint8Array(total)
  let pos = 0

  for (const link of prepared) {
    out[pos++] = 0x12
    pos = writeVarintFast(out, pos, link.innerLen)
    // Field 1: Hash
    out[pos++] = 0x0a
    pos = writeVarintFast(out, pos, link.hash.length)
    out.set(link.hash, pos)
    pos += link.hash.length
    // Field 2: Name
    if (link.nameBytes !== undefined) {
      out[pos++] = 0x12
      pos = writeVarintFast(out, pos, link.nameBytes.length)
      out.set(link.nameBytes, pos)
      pos += link.nameBytes.length
    }
    // Field 3: Tsize
    if (link.tsize !== undefined) {
      out[pos++] = 0x18
      pos = writeVarintFast(out, pos, link.tsize)
    }
  }

  if (node.data !== undefined) {
    out[pos++] = 0x0a
    pos = writeVarintFast(out, pos, node.data.length)
    out.set(node.data, pos)
  }

  return out
}
