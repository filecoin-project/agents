/**
 * Strict encoder and decoder for the UnixFS v1 protobuf `Data` message.
 *
 * Preserves the exact wire `filesize` (field 3) and `hashType` (field 5)
 * fields on decode instead of dropping or recomputing them, rejects varints
 * past 64 bits and truncated trailing varints, and enforces the exact wire
 * type of every known field.
 *
 * @see https://specs.ipfs.tech/unixfs/
 * @see https://github.com/ipfs/specs/blob/main/UNIXFS.md#data-format
 * @module
 */

import type { ProtoReader } from 'iso-protobuf'
import { UnixFSError } from './errors.ts'
import {
  MAX_UINT32,
  signedInt64ToUint64,
  toUint64,
  uint64ToSignedInt64,
  varintLength,
  writeVarintFast,
} from './varint.ts'
import {
  createProtoReader,
  mapProtobufError,
  WireType,
  writeFixed32,
} from './wire.ts'

/** Multihash code of `murmur3-x64-64`, the HAMT hash function UnixFS defines. */
export const HAMT_HASH_MURMUR3_X64_64 = 0x22n

/** Default POSIX file mode (`0o644`) omitted by canonical UnixFS encoders. */
export const DEFAULT_FILE_MODE = 0o644

/** Default POSIX directory mode (`0o755`) omitted by canonical UnixFS encoders. */
export const DEFAULT_DIRECTORY_MODE = 0o755

/** Numeric values of the `Data.DataType` enum in `unixfs.proto`. */
const UNIXFS_TYPE_CODE = {
  raw: 0,
  directory: 1,
  file: 2,
  metadata: 3,
  symlink: 4,
  'hamt-sharded-directory': 5,
} as const

/** UnixFS node type string. */
export type UnixFSType = keyof typeof UNIXFS_TYPE_CODE

const CODE_TO_TYPE: readonly UnixFSType[] = [
  'raw',
  'directory',
  'file',
  'metadata',
  'symlink',
  'hamt-sharded-directory',
]

/** Modification timestamp encoded in the UnixFS `UnixTime` message (field 8). */
export interface UnixFSTime {
  /** Whole seconds since the Unix epoch (signed 64-bit integer). */
  secs: bigint
  /** Optional fractional nanoseconds (`fixed32`). */
  nsecs?: number | undefined
}

/**
 * Decoded UnixFS `Data` message.
 *
 * Every field reflects what was present on the wire: `fileSize` is the literal
 * field 3 value (or `undefined` if absent), never recomputed from `data` and
 * `blockSizes`. Use {@link computedFileSize} to sum `data.length` and
 * `blockSizes`.
 */
export interface UnixFSData {
  /** Node type (field 1). */
  type: UnixFSType
  /** Inline bytes for files/symlinks/metadata, or the HAMT bitfield (field 2). */
  data?: Uint8Array | undefined
  /** Exact wire `filesize` value (field 3), or `undefined` when omitted. */
  fileSize?: bigint | undefined
  /** Byte length covered by each child link (field 4). */
  blockSizes: bigint[]
  /** Multihash code for HAMT sharding (field 5). */
  hashType?: bigint | undefined
  /** HAMT bucket fanout (field 6). */
  fanout?: bigint | undefined
  /** POSIX mode bits (field 7), preserved verbatim from the wire. */
  mode?: number | undefined
  /** Modification time (field 8). */
  mtime?: UnixFSTime | undefined
}

/** Input accepted by {@link encodeUnixfs}. */
export interface UnixFSInput {
  /** Node type (field 1). */
  type: UnixFSType
  /** Inline bytes or HAMT bitfield (field 2). Empty buffers are omitted on the wire. */
  data?: Uint8Array | undefined
  /**
   * Explicit `filesize` to write as field 3. When omitted for `'file'` or
   * `'raw'` nodes, {@link encodeUnixfs} writes {@link computedFileSize}.
   */
  fileSize?: bigint | number | undefined
  /** Byte length covered by each child link (field 4). */
  blockSizes?: readonly (bigint | number)[] | undefined
  /** Multihash code for HAMT sharding (field 5). */
  hashType?: bigint | number | undefined
  /** HAMT bucket fanout (field 6). */
  fanout?: bigint | number | undefined
  /** POSIX mode bits (field 7). Written verbatim whenever defined. */
  mode?: number | undefined
  /** Modification time (field 8). */
  mtime?: UnixFSTime | undefined
}

/**
 * Return whether `type` is a UnixFS directory (`'directory'` or
 * `'hamt-sharded-directory'`).
 *
 * @param type - UnixFS node type.
 */
export function isDirectoryType(type: UnixFSType): boolean {
  return type === 'directory' || type === 'hamt-sharded-directory'
}

/**
 * Compute a node's logical file size from its inline `data` and `blockSizes`.
 *
 * Returns `0n` for directories and HAMT shards, matching the UnixFS spec.
 *
 * @param node - Decoded or partial UnixFS node.
 */
export function computedFileSize(
  node: Pick<UnixFSInput, 'type' | 'data' | 'blockSizes'>
): bigint {
  if (isDirectoryType(node.type)) return 0n
  let total = BigInt(node.data?.length ?? 0)
  if (node.blockSizes != null) {
    for (const size of node.blockSizes) {
      total += toUint64(size, 'blockSize')
    }
  }
  return total
}

function expectWireType(
  fieldName: string,
  actual: number,
  expected: number
): void {
  if (actual !== expected) {
    throw new UnixFSError(
      'invalid-wire-type',
      `UnixFS field "${fieldName}" requires wire type ${expected}, got ${actual}`
    )
  }
}

/** Maximum valid fractional nanoseconds in `UnixTime` (`999_999_999`). */
const MAX_NSECS = 999_999_999

interface DecodedUnixTimeState {
  secs: bigint
  hasSecs: boolean
  nsecs: number | undefined
}

function decodeUnixTime(
  reader: ProtoReader,
  end: number,
  target?: DecodedUnixTimeState
): DecodedUnixTimeState {
  let secs = target?.secs ?? 0n
  let hasSecs = target?.hasSecs ?? false
  let nsecs = target?.nsecs
  const savedEnd = reader.end
  reader.end = end
  try {
    while (reader.pos < end) {
      const tag = reader.readTag()
      const field = tag >>> 3
      const wire = tag & 7
      switch (field) {
        case 1: {
          expectWireType('mtime.Seconds', wire, WireType.Varint)
          secs = uint64ToSignedInt64(reader.uint64())
          hasSecs = true
          break
        }
        case 2: {
          expectWireType('mtime.FractionalNanoseconds', wire, WireType.Fixed32)
          const val = reader.fixed32()
          if (val > MAX_NSECS) {
            throw new UnixFSError(
              'invalid-unixfs',
              `UnixFS mtime FractionalNanoseconds must be in [0, ${MAX_NSECS}], got ${val}`
            )
          }
          // Accept wire `0` emitted by `ipfs-unixfs` / Helia and normalize to
          // omitted `nsecs`. Encoding omits `0` per the UnixFS spec and Go `boxo`.
          nsecs = val === 0 ? undefined : val
          break
        }
        default: {
          reader.skip(wire)
          break
        }
      }
    }
  } finally {
    reader.end = savedEnd
  }
  return { secs, hasSecs, nsecs }
}

/**
 * Decode a UnixFS `Data` protobuf message.
 *
 * Enforces strict 64-bit varint decoding, rejects truncated varints and wrong
 * wire types on known fields, preserves wire `fileSize` and `hashType`
 * verbatim, and skips unknown fields safely per the protobuf wire format.
 *
 * @param bytes - Encoded UnixFS `Data` bytes (typically `PBNode.data`).
 * @throws {UnixFSError} On malformed wire framing, wrong wire type, invalid enum value, or missing required `Type`.
 */
export function decodeUnixfs(bytes: Uint8Array): UnixFSData {
  let type: UnixFSType | undefined
  let data: Uint8Array | undefined
  let fileSize: bigint | undefined
  const blockSizes: bigint[] = []
  let hashType: bigint | undefined
  let fanout: bigint | undefined
  let mode: number | undefined
  let mtimeState: DecodedUnixTimeState | undefined

  const reader = createProtoReader(bytes)
  const len = bytes.length
  try {
    while (reader.pos < len) {
      const tag = reader.readTag()
      const field = tag >>> 3
      const wire = tag & 7
      switch (field) {
        case 1: {
          expectWireType('Type', wire, WireType.Varint)
          const raw = reader.uint64()
          const mapped = raw <= 5n ? CODE_TO_TYPE[Number(raw)] : undefined
          if (mapped === undefined) {
            throw new UnixFSError(
              'invalid-unixfs',
              `Unknown UnixFS DataType ${raw}`
            )
          }
          type = mapped
          break
        }
        case 2: {
          expectWireType('Data', wire, WireType.Bytes)
          data = reader.bytes()
          break
        }
        case 3: {
          expectWireType('filesize', wire, WireType.Varint)
          fileSize = reader.uint64()
          break
        }
        case 4: {
          if (wire === WireType.Varint) {
            blockSizes.push(reader.uint64())
          } else if (wire === WireType.Bytes) {
            reader.packedUint64(blockSizes)
          } else {
            throw new UnixFSError(
              'invalid-wire-type',
              `UnixFS field "blocksizes" requires wire type 0 or 2, got ${wire}`
            )
          }
          break
        }
        case 5: {
          expectWireType('hashType', wire, WireType.Varint)
          hashType = reader.uint64()
          break
        }
        case 6: {
          expectWireType('fanout', wire, WireType.Varint)
          fanout = reader.uint64()
          break
        }
        case 7: {
          expectWireType('mode', wire, WireType.Varint)
          const val = reader.uint64()
          if (val > BigInt(MAX_UINT32)) {
            throw new UnixFSError('overflow', 'UnixFS mode overflows uint32')
          }
          mode = Number(val)
          break
        }
        case 8: {
          expectWireType('mtime', wire, WireType.Bytes)
          const mtimeBytes = reader.bytes()
          const mtimeEnd = reader.pos
          reader.pos = mtimeEnd - mtimeBytes.length
          mtimeState = decodeUnixTime(reader, mtimeEnd, mtimeState)
          break
        }
        default: {
          reader.skip(wire)
          break
        }
      }
    }
  } catch (error) {
    mapProtobufError(error)
  }

  if (type === undefined) {
    throw new UnixFSError(
      'invalid-unixfs',
      'UnixFS Data message is missing required Type field'
    )
  }

  let mtime: UnixFSTime | undefined
  if (mtimeState !== undefined) {
    if (!mtimeState.hasSecs) {
      throw new UnixFSError(
        'invalid-unixfs',
        'UnixFS mtime message is missing required Seconds field'
      )
    }
    mtime =
      mtimeState.nsecs === undefined
        ? { secs: mtimeState.secs }
        : { secs: mtimeState.secs, nsecs: mtimeState.nsecs }
  }

  const out: UnixFSData = { type, blockSizes }
  if (data !== undefined) out.data = data
  if (fileSize !== undefined) out.fileSize = fileSize
  if (hashType !== undefined) out.hashType = hashType
  if (fanout !== undefined) out.fanout = fanout
  if (mode !== undefined) out.mode = mode
  if (mtime !== undefined) out.mtime = mtime
  return out
}

/** Validate `mtime.nsecs` and return the wire value, omitting `0` per UnixFS spec. */
function normalizeNsecs(nsecs: number | undefined): number | undefined {
  if (nsecs === undefined) return undefined
  if (!Number.isInteger(nsecs) || nsecs < 0 || nsecs > MAX_NSECS) {
    throw new RangeError(
      `UnixFS mtime.nsecs must be an integer in [0, ${MAX_NSECS}]`
    )
  }
  return nsecs === 0 ? undefined : nsecs
}

function resolveUnixfsTypeCode(type: UnixFSType): number {
  if (typeof type !== 'string' || !Object.hasOwn(UNIXFS_TYPE_CODE, type)) {
    throw new UnixFSError(
      'invalid-unixfs',
      `Unknown UnixFS type "${String(type)}"`
    )
  }
  return UNIXFS_TYPE_CODE[type]
}

interface PreparedUnixfs {
  typeCode: number
  data: Uint8Array | undefined
  fileSize: bigint | undefined
  blockSizes: readonly (bigint | number)[] | undefined
  hashType: bigint | undefined
  fanout: bigint | undefined
  mode: number | undefined
  mtimeSecs: bigint | undefined
  mtimeNsecs: number | undefined
  mtimeLen: number | undefined
  total: number
}

/** Validate and normalize a {@link UnixFSInput} once for both sizing and encoding. */
function prepareUnixfs(input: UnixFSInput): PreparedUnixfs {
  const typeCode = resolveUnixfsTypeCode(input.type)
  const data =
    input.data !== undefined && input.data.length > 0 ? input.data : undefined

  // Field 1 (Type): tag 0x08 (1 byte) + enum varint (1 byte for 0..5).
  let total = 2
  if (data !== undefined) {
    total += 1 + varintLength(data.length) + data.length
  }

  const needsComputedSize =
    input.fileSize === undefined &&
    (input.type === 'file' || input.type === 'raw')
  let computedSum =
    needsComputedSize && data !== undefined ? BigInt(data.length) : 0n

  const blockSizes = input.blockSizes
  if (blockSizes !== undefined) {
    for (let i = 0; i < blockSizes.length; i++) {
      const size = blockSizes[i] as bigint | number
      total += 1 + varintLength(size)
      if (needsComputedSize) {
        computedSum += typeof size === 'number' ? BigInt(size) : size
      }
    }
  }

  const fileSize =
    input.fileSize === undefined
      ? needsComputedSize
        ? computedSum
        : undefined
      : toUint64(input.fileSize, 'fileSize')
  if (fileSize !== undefined) {
    total += 1 + varintLength(fileSize)
  }

  const hashType =
    input.hashType === undefined
      ? undefined
      : toUint64(input.hashType, 'hashType')
  if (hashType !== undefined) {
    total += 1 + varintLength(hashType)
  }

  const fanout =
    input.fanout === undefined ? undefined : toUint64(input.fanout, 'fanout')
  if (fanout !== undefined) {
    total += 1 + varintLength(fanout)
  }

  if (input.mode !== undefined) {
    if (
      !Number.isInteger(input.mode) ||
      input.mode < 0 ||
      input.mode > MAX_UINT32
    ) {
      throw new RangeError('UnixFS mode must be an unsigned 32-bit integer')
    }
    total += 1 + varintLength(input.mode)
  }

  const mtimeSecs =
    input.mtime === undefined
      ? undefined
      : signedInt64ToUint64(input.mtime.secs, 'mtime.secs')
  const mtimeNsecs =
    input.mtime === undefined ? undefined : normalizeNsecs(input.mtime.nsecs)
  const mtimeLen =
    mtimeSecs === undefined
      ? undefined
      : 1 + varintLength(mtimeSecs) + (mtimeNsecs === undefined ? 0 : 5)
  if (mtimeLen !== undefined) {
    total += 1 + varintLength(mtimeLen) + mtimeLen
  }

  return {
    typeCode,
    data,
    fileSize,
    blockSizes,
    hashType,
    fanout,
    mode: input.mode,
    mtimeSecs,
    mtimeNsecs,
    mtimeLen,
    total,
  }
}

/**
 * Compute the exact encoded byte length of a UnixFS `Data` message without
 * allocating the output buffer.
 *
 * @param input - UnixFS node fields.
 */
export function unixfsEncodedLength(input: UnixFSInput): number {
  return prepareUnixfs(input).total
}

/**
 * Encode a UnixFS `Data` message into canonical protobuf bytes.
 *
 * Field order matches `unixfs.proto` (fields 1 through 8). Empty `data` is
 * omitted. For `'file'` and `'raw'` nodes, `fileSize` defaults to
 * {@link computedFileSize} when omitted. `mode` is written verbatim whenever
 * defined; callers following UnixFS 1.5 omit default modes (`0o644` / `0o755`)
 * before encoding.
 *
 * @param input - UnixFS node fields.
 * @throws {UnixFSError | RangeError} If `type` or any numeric field is invalid.
 */
export function encodeUnixfs(input: UnixFSInput): Uint8Array {
  const {
    typeCode,
    data,
    fileSize,
    blockSizes,
    hashType,
    fanout,
    mode,
    mtimeSecs,
    mtimeNsecs,
    mtimeLen,
    total,
  } = prepareUnixfs(input)

  const out = new Uint8Array(total)
  let pos = 0

  // Field 1: Type (varint, tag = (1 << 3) | 0 = 0x08)
  out[pos++] = 0x08
  out[pos++] = typeCode

  // Field 2: Data (bytes, tag = (2 << 3) | 2 = 0x12)
  if (data !== undefined) {
    out[pos++] = 0x12
    pos = writeVarintFast(out, pos, data.length)
    out.set(data, pos)
    pos += data.length
  }

  // Field 3: filesize (uint64, tag = (3 << 3) | 0 = 0x18)
  if (fileSize !== undefined) {
    out[pos++] = 0x18
    pos = writeVarintFast(out, pos, fileSize)
  }

  // Field 4: blocksizes (repeated uint64, tag = (4 << 3) | 0 = 0x20)
  if (blockSizes !== undefined) {
    for (let i = 0; i < blockSizes.length; i++) {
      out[pos++] = 0x20
      pos = writeVarintFast(out, pos, blockSizes[i] as bigint | number)
    }
  }

  // Field 5: hashType (uint64, tag = (5 << 3) | 0 = 0x28)
  if (hashType !== undefined) {
    out[pos++] = 0x28
    pos = writeVarintFast(out, pos, hashType)
  }

  // Field 6: fanout (uint64, tag = (6 << 3) | 0 = 0x30)
  if (fanout !== undefined) {
    out[pos++] = 0x30
    pos = writeVarintFast(out, pos, fanout)
  }

  // Field 7: mode (uint32, tag = (7 << 3) | 0 = 0x38)
  if (mode !== undefined) {
    out[pos++] = 0x38
    pos = writeVarintFast(out, pos, mode)
  }

  // Field 8: mtime (UnixTime, tag = (8 << 3) | 2 = 0x42)
  if (mtimeSecs !== undefined && mtimeLen !== undefined) {
    out[pos++] = 0x42
    pos = writeVarintFast(out, pos, mtimeLen)
    out[pos++] = 0x08
    pos = writeVarintFast(out, pos, mtimeSecs)
    if (mtimeNsecs !== undefined) {
      out[pos++] = 0x15
      pos = writeFixed32(out, pos, mtimeNsecs)
    }
  }

  return out
}
