# @filecoin-project/unixfs

TypeScript package for UnixFS v1, DAG-PB, CIDv0 and CIDv1, Murmur3-x64-128, HAMT sharding, and the IPIP-499 `unixfs-v1-2025` importer. Built on `iso-base`, `iso-hash`, and `iso-protobuf`, it runs in Node.js, browsers, and Cloudflare Workers using standard `Uint8Array`, `TextEncoder`, `TextDecoder`, and WebCrypto `crypto.subtle`.

```sh
npm install @filecoin-project/unixfs
```

## What it exports

The root export re-exports every public symbol. Each module is also a subpath export.

| Subpath      | Contents                                                                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/varint`    | Strict 64-bit LEB128 varints (`readVarint`, `readMinimalVarint`, `tryReadSafeVarint`, `writeVarint`, `encodeVarint`, `varintLength`, `toUint64`, signed int64 helpers)                                                                                                                                                     |
| `/wire`      | Protobuf wire type constants (`WireType`), `writeFixed32`, and strict UTF-8 helpers (`encodeUtf8`, `decodeUtf8`, `utf8ByteLength`)                                                                                                                                                                                         |
| `/multibase` | Strict unpadded base32 (`encodeBase32`, `decodeBase32`), base36 (`encodeBase36`, `decodeBase36`), base58btc (`encodeBase58`, `decodeBase58`), and prefixed multibase codecs (`encodeMultibase`, `decodeMultibase`)                                                                                                         |
| `/cid`       | Binary and string CIDv0 and CIDv1 codecs (`decodeCid`, `decodeCidPrefix`, `parseCid`, `formatCid`, `createCidV0`, `createCidV1`, `toCidV0`, `toCidV1`, `sameCid`, `equalCidBytes`), `Block`, and block hashing and verification (`hashBlock`, `sha256`, `verifyBlock`, `canVerifyBlock`, `inlineBlockBytes`, `equalBytes`) |
| `/unixfs`    | Strict UnixFS `Data` and `UnixTime` codec (`decodeUnixfs`, `encodeUnixfs`, `computedFileSize`, `unixfsEncodedLength`, `isDirectoryType`)                                                                                                                                                                                   |
| `/dag-pb`    | Strict DAG-PB (`0x70`) codec (`decodeDagPb`, `encodeDagPb`, `dagPbEncodedLength`)                                                                                                                                                                                                                                          |
| `/murmur3`   | `murmur3X64128` and `murmur3X6464` (backed by `iso-hash/murmur3`)                                                                                                                                                                                                                                                          |
| `/hamt`      | `HamtBucket`, `encodeHamtBitfield`, `hamtPrefix`, `hamtPrefixLength`, `hamtSlotForKey`, `hamtSlotFromHash`, and re-exported Murmur3 helpers                                                                                                                                                                                |
| `/importer`  | IPIP-499 `unixfs-v1-2025` importer (`importUnixfs`, `importFile`, `importBytes`, `importDirectory`), fixed 1 MiB chunking, balanced trees, and HAMT sharding                                                                                                                                                               |
| `/exporter`  | UnixFS reader (`decodeUnixfsNode`, `lookupDirectory`, `listDirectory`, `resolveUnixfs`, `readUnixfsFile`) for raw leaves, files, directories, and HAMT shards                                                                                                                                                              |
| `/errors`    | `UnixFSError` and `UnixFSErrorCode`                                                                                                                                                                                                                                                                                        |

## Differences from `ipfs-unixfs`, `protons-runtime`, and `ipfs-unixfs-importer`

- **Wire fields stay intact.** `decodeUnixfs` keeps the wire `fileSize` (field 3) and `hashType` (field 5) verbatim as `bigint | undefined`. Call `computedFileSize(node)` to sum `data.length` and `blockSizes`, and compare the two explicitly.
- **Strict 64-bit varints.** `readVarint` rejects varints past 64 bits (including a 10th byte above `0x01`) and truncated trailing varints, matching Go's `protowire.ConsumeVarint`. Padded varints up to 10 bytes within 64 bits are accepted.
- **Strict wire types.** Every known UnixFS field (`Type`, `Data`, `filesize`, `blocksizes`, `hashType`, `fanout`, `mode`, `mtime`) rejects unexpected wire types instead of silently skipping them.
- **Strict CID and DAG-PB framing.** `decodeCid` requires minimally encoded multiformats varints (matching `multiformats` and `go-cid`), and `encodeDagPb` validates every link CID before encoding. `decodeDagPb` uses `TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`, so it rejects invalid UTF-8 and preserves a leading U+FEFF byte-order mark in link names. `PBLink.tsize` is a `bigint`, keeping full 64-bit precision.
- **Strict `UnixTime` (`mtime`).** `decodeUnixfs` requires `Seconds` in `UnixTime`, rejects `FractionalNanoseconds` above `999_999_999`, and normalizes wire `0` (emitted by `ipfs-unixfs`) to omitted `nsecs`. `encodeUnixfs` omits `FractionalNanoseconds` when `nsecs` is `0`, matching Go `boxo`.
- **IPIP-499 directory sharding and clean tree building.** `importUnixfs` measures the complete serialized flat DAG-PB block size (including flushed subdirectory links) against `shardSplitThresholdBytes` (256 KiB), following IPIP-499 and Go `boxo`. `ipfs-unixfs-importer@17.1.1` skips unflushed subdirectory links in its incremental estimate, so a directory with enough populated subdirectories to cross 256 KiB shards here even when `ipfs-unixfs-importer@17.1.1` leaves it flat. `importUnixfs` also accepts directories in any order without dropping children, writes no orphan empty-directory or unreachable single-chunk raw blocks, splits paths strictly on `/` without `\/` escaping, rejects `..`, NUL bytes, ill-formed UTF-16, duplicate file paths, and file-or-directory conflicts (repeated directory entries merge metadata in input order), caps `shardFanoutBits` to `[3, 10]` (fanout 8 to 1,024), cancels Web `ReadableStream` sources via `reader.cancel()` (and generic `AsyncIterable` sources via best-effort `iterator.return()`) on failure, `AbortSignal`, or early exit, and returns the requested entry from `importFile` and `importDirectory` (or the wrapping root when `wrapWithDirectory: true`, unlike `ipfs-unixfs-importer`'s `first()` behavior). Symlink import candidates are not supported.

## File content buffers

The buffer reuse rules for `importUnixfs`, `importFile`, and `importBytes` depend on the source.

- Keep a direct `Uint8Array` unchanged until `importUnixfs` yields the file entry or the single-file helper resolves.
- A sync or async iterable can reuse its scratch buffer when the importer calls `next()` again.
- A Web `ReadableStream` producer must leave each chunk unchanged after `enqueue()`. The stream can pull again before the importer reads the chunk. If the producer reuses a scratch buffer, enqueue a copy with `controller.enqueue(new Uint8Array(scratch))`.

## Path resolution

`resolveUnixfs` calls `beforeBlock(cid, remainingSegments)` before fetching the root and each node named by a path segment. Internal HAMT shard reads skip this hook. To track every read, record calls to `blockstore.get`.

## Usage

### Decode and validate a UnixFS node

```ts
import {
  computedFileSize,
  decodeDagPb,
  decodeUnixfs,
  HAMT_HASH_MURMUR3_X64_64,
} from '@filecoin-project/unixfs'

const pb = decodeDagPb(blockBytes)
if (pb.data == null) throw new Error('missing UnixFS data')
const node = decodeUnixfs(pb.data)

if (node.type === 'file' && (node.fileSize ?? 0n) !== computedFileSize(node)) {
  throw new Error('stated fileSize does not match blockSizes')
}
if (
  node.type === 'hamt-sharded-directory' &&
  node.hashType != null &&
  node.hashType !== HAMT_HASH_MURMUR3_X64_64
) {
  throw new Error('unsupported HAMT hashType')
}
```

### Import files with `unixfs-v1-2025`

```ts
import { type Cid, importUnixfs } from '@filecoin-project/unixfs'

const blocks = new Map<string, Uint8Array>()
const blockstore = {
  put(cid: Cid, bytes: Uint8Array) {
    blocks.set(cid.toString(), bytes)
  },
}

let root: Cid | undefined
for await (const entry of importUnixfs(
  [
    {
      path: 'site/index.html',
      content: new TextEncoder().encode('<h1>hi</h1>'),
    },
    { path: 'site/empty' },
  ],
  blockstore
)) {
  root = entry.cid
}
```

## Development

```sh
pnpm exec playwright install chromium
pnpm --filter @filecoin-project/unixfs typecheck
pnpm --filter @filecoin-project/unixfs test
pnpm --filter @filecoin-project/unixfs test:node
pnpm --filter @filecoin-project/unixfs test:browser
pnpm --filter @filecoin-project/unixfs lint
pnpm --filter @filecoin-project/unixfs build
```

`test` runs Vitest in Node.js and Chromium. Use `test:node` or `test:browser` to run one environment. The tests compare the results with `ipfs-unixfs`, `@ipld/dag-pb`, `@multiformats/murmur3`, and `ipfs-unixfs-importer` (installed as `devDependencies` only).
