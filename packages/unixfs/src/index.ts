/**
 * `@filecoin-project/unixfs`: zero-dependency strict protobuf wire primitives,
 * UnixFS v1 and DAG-PB codecs, CIDv0/CIDv1 helpers, Murmur3-x64-128 and HAMT
 * sharding, and the IPIP-499 `unixfs-v1-2025` importer.
 *
 * @see https://specs.ipfs.tech/unixfs/
 * @see https://ipld.io/specs/codecs/dag-pb/spec/
 * @see https://github.com/ipfs/specs/pull/499
 * @module
 */

export {
  type Block,
  type Cid,
  type CidInput,
  canVerifyBlock,
  createCidV1,
  DAG_PB_CODEC,
  decodeCid,
  decodeCidPrefix,
  equalBytes,
  equalCidBytes,
  hashBlock,
  IDENTITY_CODE,
  inlineBlockBytes,
  type MultihashDigest,
  RAW_CODEC,
  SHA256_CODE,
  SHA256_LENGTH,
  sameCid,
  sha256,
  toCidBytes,
  toCidV1,
  verifyBlock,
} from './cid.ts'
export {
  compareLinkNames,
  dagPbEncodedLength,
  decodeDagPb,
  type EncodeDagPbOptions,
  encodeDagPb,
  type PBLink,
  type PBLinkInput,
  type PBNode,
  type PBNodeInput,
} from './dag-pb.ts'
export { UnixFSError, type UnixFSErrorCode } from './errors.ts'
export {
  decodeUnixfsNode,
  type ListDirectoryBudget,
  type ListDirectoryOptions,
  listDirectory,
  lookupDirectory,
  type ReadableBlockstore,
  type ReadUnixFSFileOptions,
  type ResolveUnixFSOptions,
  readUnixfsFile,
  resolveUnixfs,
  type UnixFSDirectoryEntry,
  type UnixFSDirectoryNode,
  type UnixFSFileChild,
  type UnixFSFileLink,
  type UnixFSFileNode,
  type UnixFSNode,
  type UnixFSSymlinkNode,
} from './exporter.ts'
export {
  encodeHamtBitfield,
  HamtBucket,
  type HamtChild,
  type HamtLeaf,
  hamtPrefix,
  hamtPrefixLength,
  hamtSlotForKey,
  hamtSlotFromHash,
  MAX_HAMT_DEPTH,
  MAX_HAMT_FANOUT,
  MAX_HAMT_FANOUT_BITS,
  MIN_HAMT_FANOUT_BITS,
} from './hamt.ts'
export {
  type ByteSource,
  type DirectoryCandidate,
  type FileCandidate,
  type ImportCandidate,
  type ImportedLeaf,
  type ImportOptions,
  type ImportResult,
  importBytes,
  importDirectory,
  importFile,
  importUnixfs,
  type LeafImporter,
  UNIXFS_V1_2025_CHUNK_SIZE,
  UNIXFS_V1_2025_MAX_CHILDREN,
  UNIXFS_V1_2025_SHARD_FANOUT_BITS,
  UNIXFS_V1_2025_SHARD_SPLIT_THRESHOLD,
  type WritableBlockstore,
} from './importer.ts'
export { murmur3X6464, murmur3X64128 } from './murmur3.ts'
export {
  computedFileSize,
  DEFAULT_DIRECTORY_MODE,
  DEFAULT_FILE_MODE,
  decodeUnixfs,
  encodeUnixfs,
  HAMT_HASH_MURMUR3_X64_64,
  isDirectoryType,
  type UnixFSData,
  type UnixFSInput,
  type UnixFSTime,
  type UnixFSType,
  unixfsEncodedLength,
} from './unixfs.ts'
export {
  encodeVarint,
  MAX_INT64,
  MAX_UINT32,
  MAX_UINT64,
  MIN_INT64,
  readMinimalVarint,
  readVarint,
  signedInt64ToUint64,
  toUint64,
  uint64ToSignedInt64,
  varintLength,
  writeVarint,
} from './varint.ts'
export {
  decodeUtf8,
  encodeUtf8,
  readBytes,
  readFixed32,
  readTag,
  skipField,
  utf8ByteLength,
  WireType,
  type WireTypeValue,
  writeFixed32,
} from './wire.ts'
