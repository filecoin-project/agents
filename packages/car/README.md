# `@filecoin-project/car`

Strict CARv1 header codec, section framing, streaming reader, incremental push-based block indexer, and writer built on `@filecoin-project/unixfs`. It runs in Node.js, browsers, and Cloudflare Workers without `@ipld/car`, `@ipld/dag-cbor`, or `cborg`.

## Subpath exports

| Subpath    | Contents                                                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `.`        | Full CARv1 API (headers, sections, reader, indexer, writer, errors)                                                               |
| `/errors`  | `CarError` and `CarErrorCode`                                                                                                     |
| `/header`  | Canonical DAG-CBOR CARv1 header codec (`encodeCarHeader`, `carHeaderLength`, `decodeCarHeader`, `decodeCarHeaderBody`)            |
| `/section` | Section sizing and framing (`carSectionLength`, `encodeCarSectionHeader`, `encodeCarSection`, `writeCarSection`, `readCarVarint`) |
| `/reader`  | Streaming and in-memory CARv1 readers (`openCar`, `readCar`, `decodeCar`)                                                         |
| `/indexer` | Push-based zero-copy block offset indexer (`CarIndexer`)                                                                          |
| `/writer`  | Single-allocation and streaming CARv1 writers (`encodeCar`, `writeCar`, `carByteLength`)                                          |

## Behavior

- **Strict CARv1 headers.** `encodeCarHeader` writes deterministic DAG-CBOR (`{ roots, version: 1 }`) matching `@ipld/car` and `@ipld/dag-cbor` byte-for-byte. `decodeCarHeader` and `decodeCarHeaderBody` accept either key order, reject non-v1 versions (including CARv2 pragmas) with `CarError('unsupported-version')`, and reject unknown keys, duplicate keys, non-tag-42 roots, and trailing bytes.
- **Bounded memory on streaming reads.** `openCar` and `readCar` check `maxHeaderBytes` (default 64 KiB) and `maxSectionBytes` (default 8 MiB) before buffering a header or section, and copy each section into one exact-sized buffer so 1-byte input chunks never retain chunk arrays.
- **Zero-copy block indexing.** `CarIndexer.push(chunk, onBlock)` parses each section's varint and CID and skips block payload bytes without copying or holding payloads in memory.

## Usage

```ts
import { hashBlock, RAW_CODEC } from '@filecoin-project/unixfs'
import { encodeCar, openCar } from '@filecoin-project/car'

const bytes = new TextEncoder().encode('hello car')
const cid = await hashBlock(bytes, RAW_CODEC)
const car = encodeCar([cid], [{ cid, bytes }])

const reader = await openCar(car)
for await (const block of reader.blocks()) {
  console.log(block.cid.toString(), block.bytes.length)
}
```

## Development

`test` runs Vitest in Node.js and Chromium. Use `test:node` or `test:browser` to run one environment.

```bash
pnpm exec playwright install chromium
pnpm --filter @filecoin-project/car build
pnpm --filter @filecoin-project/car check
pnpm --filter @filecoin-project/car test
pnpm --filter @filecoin-project/car test:node
pnpm --filter @filecoin-project/car test:browser
```
