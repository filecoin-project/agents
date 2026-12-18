# Encryption with FEE and Keysmith

`filecoin put --encrypt` encrypts a file or folder locally. Anyone can fetch the ciphertext. To read the contents, the CLI needs a session key with a matching Grant or a share link with its Access key. The owner can also [unlock the upload in a browser](#share-links-open-one-upload) with the wallet that created the group key.

[`@filecoin-project/encryption`](../../packages/encryption/README.md) implements the format for the CLI and `filecoin.page`. The [workspace lockfile](../../pnpm-lock.yaml) pins `filecoin-encryption-envelope` 0.1.2 and `@filoz/keysmith` 0.3.0. [filecoin-pin 3.0.0](https://github.com/filecoin-project/filecoin-pin/releases/tag/v3.0.0) shipped Keysmith format 2 on 2026-12-10. The [production Filecoin Pay console](https://github.com/FilOzone/filecoin-pay-explorer/actions/runs/48811264659) issues format 2 Grants.

## How the parts fit together

```mermaid
flowchart LR
  wallet[Owner wallet] -->|signs GroupKey and ReadGrant| console[Filecoin Pay console]
  console -->|wrapped Grant| cli[filecoin CLI]
  cli -->|session key and Grant| ks[Keysmith]
  ks -->|fresh piece key and public labels| fee[FEE]
  input[File or folder] -->|inner CAR| fee
  fee -->|encrypted.fee| outer[Outer CAR]
  outer -->|stored piece| providers[Storage providers]
```

The Filecoin Encryption Envelope (FEE) protects the bytes. Keysmith derives a separate key for each upload. A Grant lets the session derive upload keys for the entire tree or one subtree. On-chain permissions separately control who can add pieces and create data sets.

## An encrypted upload is a CAR inside a CAR

| Layer           | Contents                                                                          | Identifier                                                  |
| --------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Inner CAR       | A UnixFS directory with one entry, the original file or folder under its own name | The wrapper's plaintext root CID stays inside the envelope. |
| `encrypted.fee` | A public FEE header followed by the encrypted inner CAR and authentication tags   | The UnixFS file's CID is the encrypted root CID.            |
| Outer CAR       | The envelope as one UnixFS file, without another directory                        | The PieceCID identifies the complete stored CAR.            |

### The inner CAR's block order and wrapper

Both CARs use CARv1 and the `unixfs-v1-2025` profile. A [plain put](../../packages/filecoin-cli/src/storage/dfs-car.ts) writes blocks depth-first. The [inner CAR](../../packages/encryption/src/car/layout.ts) starts with the wrapper and all DAG-PB nodes breadth-first, then writes raw leaves in file order. Each CID appears once, at its first use.

For a folder with two files of two chunks each, the orders look like this.

```text
plain   photos a.jpg a#1 a#2 b.jpg b#1 b#2
inner   wrapper photos a.jpg b.jpg a#1 a#2 b#1 b#2
```

The wrapper preserves the input name even for a single file. Its child has the same CID as the unwrapped input. With all metadata first, a streaming reader knows where to write every leaf. A browser can compute the ranges for one file without reading the others.

## FEE encrypts the bytes

[Draft FRC-0120](https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0120.md) defines a self-delimiting CBOR header using COSE, followed by ciphertext. Scheme 1 (`alg=3`) encrypts up to 64 MiB of plaintext in one AES-256-GCM operation. The [upload writer](../../packages/encryption/src/envelope/encrypt.ts) uses scheme 2, which supports range reads and caps the encoded object at 64 GiB.

### The protected header

| Label    | Field              | Value written by the CLI                         |
| -------- | ------------------ | ------------------------------------------------ |
| `1`      | `alg`              | `-65793`, chunked AES-256-GCM                    |
| `16`     | `typ`              | `application/vnd.filecoin-encryption+cose`       |
| `3`      | `content_type`     | `application/vnd.ipld.car`                       |
| `5`      | `iv`               | Random 7-byte base nonce                         |
| `-1`     | `chunk_size`       | 262,144 bytes (256 KiB)                          |
| `-65789` | `plaintext_length` | Exact length of the inner CAR, including framing |
| `-65792` | `app_metadata`     | [Keysmith's labels](#keysmiths-labels)           |

### Chunks and nonces

Each chunk carries a 16-byte tag. Only the last chunk can be shorter than `chunk_size`. Chunk `i` starts at `headerLength + i × (chunk_size + 16)`, counting from zero.

The 12-byte nonce combines the base nonce, a 4-byte big-endian index, and a final byte set to `1` on the last chunk and `0` otherwise. Every tag covers the same COSE `Enc_structure` as additional authenticated data. The nonce binds the chunk to its position and marks the end.

Treat header fields as untrusted until a tag verifies. The key resolver must parse them before that first check. FEE releases each verified chunk as it arrives, so a later failure can leave partial plaintext. Discard it unless the stream finishes and the length matches. A valid tag shows that the writer held the key. It cannot identify the writer or verify a CID inside the plaintext.

## Keysmith derives the keys

The owner signs an EIP-712 `GroupKey` message containing `owner` and `groupKeyId` under the domain `Filecoin Encryption`, version `2`. [Keysmith](https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith) uses HKDF-SHA256 with 32-byte outputs. The second argument below is the HKDF info string.

```text
groupKey = HKDF(r ‖ s, "foc/acl/group-key/v2")
childKey = HKDF(parentKey, "foc/acl/group/v2" ‖ segment)
pieceKey = HKDF(nodeKey, "foc/acl/piece/v2" ‖ saltHex)
```

Keysmith normalizes the signature to low `s`. With a recorded commitment, it asks for one signature and checks the derived key. Without one, it asks twice and rejects differing signatures. The wallet must reproduce the signature to recover the key. Keysmith also supports an Argon2id password option, which the CLI doesn't use.

- The group key opens the entire tree. Its public 16-byte ID identifies the tree.
- Each group path segment derives a child key that opens that subtree. A path has 1 to 8 names separated by `/` and at most 128 bytes total. Each name starts with a lowercase ASCII letter or digit and contains 1 to 32 characters from `a-z`, `0-9`, `.`, `_`, and `-`.
- Each upload gets a fresh 16-byte salt, encoded as lowercase `0x`-prefixed hex. The node key is the group key or the key at the chosen path. Use the resulting piece key for one envelope only.

### Keysmith's labels

| Where                 | Public fields                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| FEE `app_metadata`    | `foc/v` (number `2`), `foc/own` (lowercase owner address), `foc/gkid` (`0x` and 32 lowercase hex digits), optional `foc/group`, and `foc/salt` |
| Warm Storage data set | `foc/enc` (string `"1"`), `foc/gkid`, and `foc/kc` (the commitment, `v2.` and 32 lowercase hex digits)                                         |
| Piece                 | `ipfsRootCID` (encrypted root) and `name` (`encrypted.fee` by default)                                                                         |

The envelope carries the labels a reader needs even if a provider moves the piece to another data set. The data set commitment helps writers and owners check the group key. The CLI rejects format 1 envelopes, Grants, and share payloads. The `1` in `foc/enc` versions the data set rules independently of Keysmith.

### Encrypted uploads get their own data sets

The CLI requests `source=filecoin-cli` and `withIPFSIndexing` alongside the encryption fields. Each copy needs matching data set metadata. A plain put omits the encryption fields. [filecoin-pin](https://github.com/filecoin-project/filecoin-pin/blob/v3.0.0/documentation/encryption.md) uses its own source and supports `--no-ipfs`. A new data set adds a [monthly fee and a lifecycle reserve](architecture.md#what-a-put-costs).

In owner mode, [`chooseGroupKey`](../../packages/encryption/src/group-key.ts) groups live data sets by canonical `foc/gkid`. It skips groups with conflicting or malformed commitments or any `foc/enc` other than `"1"`. The valid group with the lowest data set ID wins. If none qualifies, the default ID is the first 16 bytes of `keccak256(utf8("filecoin/default-group-key") ‖ owner)`, using the owner's 20 address bytes. An invalid group already using that ID blocks the fallback.

The CLI writes with the group key named by its Grant. [`newPieceKey`](../../packages/encryption/src/keys.ts) rejects a write if a live data set with that ID disagrees on the commitment or encryption version.

### Grants share a key

A Keysmith grant wraps a node key for a recipient using ECDH-ES over secp256k1 and AES-256-GCM. The CLI calls the complete signed **Delivery** a **Grant**. Its text is `fgr1_` followed by the base64url encoding of the claim chain and wrapped key.

The wrapped key uses a canonical CBOR map. Fields `0` through `3` form the authenticated descriptor.

| CBOR key | Value                                                |
| -------- | ---------------------------------------------------- |
| `0`      | Format version `2`                                   |
| `1`      | `groupKey`, `group:<path>`, or `piece:<salt>`        |
| `2`, `3` | Owner address (20 bytes) and group key ID (16 bytes) |
| `4`, `5` | Ephemeral public key (65 bytes) and nonce (12 bytes) |
| `6`      | Wrapped key and tag (48 bytes)                       |

### Claim chains prove who holds a Grant

The owner signs a `ReadGrant` naming the bearer, node, network, commitments, expiry, and delegation depth. Each subsequent bearer can sign a link that retains or narrows access. A chain holds at most eight links including the root. For provider-restricted reads, the final bearer signs a `ReadRequest`.

`openDelivery` checks the chain, expiry, bearer, and delivered key against the signed claim. The [importer](../../packages/encryption/src/internal/opened-grant.ts) also checks the expected owner, chain ID, and any pinned group key ID. The CLI accepts only whole-key and group Grants for sessions.

Expiry stops compliant clients from using a Grant. Revoking on-chain permissions stops future writes. Neither can erase keys or plaintext a recipient already holds. To exclude a recipient from future uploads, use a new group key. Renaming a group changes its derived keys and leaves existing pieces under the old path.

## What the CLI has to match

The CLI shares the public encrypted upload format with filecoin-pin. It uses session Grants for encryption and decryption. filecoin-pin also supports owner-mode signing and [provider-restricted data sets](#private-data-sets-gate-the-ciphertext-too).

### The owner wallet signs, and a session key opens a Grant

`filecoin login --encrypt` requests the whole group key. `--group <path>` implies `--encrypt` and requests a subtree. A Grant can let a read-only session decrypt uploads. Adding pieces still requires the separate `addPieces` permission.

The [setup link](../../packages/encryption/src/grant.ts) sends the console four public parameters alongside the session address and network.

| Parameter   | Value                                                                                                                                                                                                           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pubkey`    | The session's uncompressed secp256k1 key-agreement public key, `0x04` and 128 hex digits                                                                                                                        |
| `pubkeysig` | The session's EIP-191 signature over `Keysmith key agreement key: <pubkey>`                                                                                                                                     |
| `node`      | `groupKey` or `group:<path>`                                                                                                                                                                                    |
| `maxdepth`  | `0` for the CLI. The [console](https://github.com/FilOzone/filecoin-pay-explorer/blob/main/apps/explorer/src/utils/setupLink.ts) accepts 0 to 7 and defaults to 7 if omitted. The package parser defaults to 0. |

The wallet owner approves the requested on-chain permissions, derives the group key, and signs the claim. The console wraps the key for the session. The user pastes the resulting Grant into the CLI. For a pending login, an agent can run `filecoin login --check` and then `filecoin grants import`. Approval alone can leave the Grant outstanding.

On an approved session, `login --encrypt` can reuse a covering Grant or continue a matching request. Otherwise use `filecoin grants request [--group <path>]`. It saves `grantRequest` and builds a Grant-only link without `scopes`. The [Grant commands](architecture.md#grants-for-encrypted-uploads) work offline against a saved session. `grants ls` reports coverage and expiry.

The CLI saves Grant text alongside the session key in `config.json` and discards unwrapped keys after use. Live saved Grants pin one group key ID. For one command, `--grant` or `FILECOIN_GRANT` replaces the saved Grants. `grants import` ignores the environment override.

### How `put --encrypt` stages an upload

1. **Select a Grant.** The CLI checks coverage before reading the input. Without `--group` it uses a whole-key Grant or the only available group. If several groups qualify, specify one. For missing or expired coverage, request a Grant or correct the supplied override.
2. **Plan the inner CAR.** The [input walk](../../packages/filecoin-cli/src/storage/encrypt.ts) rejects symlinks, special files, and backslashes in names. It skips dot-prefixed entries inside folders unless `--include-hidden` is set. The wrapper uses `basename(resolve(input))`. The package also rejects names with a leading U+FEFF or an unpaired surrogate.
3. **Check size and funds.** [`planInnerCar`](../../packages/encryption/src/car/pack.ts) checks both source bytes and planned CAR bytes against the upload limit. For each size `n`, `wrapOverhead` budgets another `4096 + groupBytes + 256 × ceil(n / 1 MiB)` bytes. A dry run stops before encryption. Pricing requires a backend and Grant metadata.
4. **Stage the envelope.** After checking funding and free disk space, the CLI streams `encrypted.fee` to `staging/<op_id>/`. The second pass checks leaf hashes and repeated data against the plan. It then reads one byte at each file's planned end to detect growth. A mismatch fails the upload with `source_changed`.
5. **Save and upload.** The [operation](../../packages/filecoin-cli/src/storage/jobs.ts) enters `state.db` only after staging. The CLI packs the envelope, prices the measured outer CAR, and requests two copies. One confirmed copy can complete the put with a `missing_copy` warning.

Keep the input stable during staging. The CLI checks files one at a time. If a log grows after its final check while the CLI checks another file, the upload can succeed without the new bytes.

Encryption draws a new salt and nonce each time. If staging fails before the CLI saves the operation, rerun `put`. Otherwise, `operations resume` reuses the staged envelope. If the envelope disappears before the CLI saves the `stored` checkpoint, `staging_missing` requires a new put. After that checkpoint, [resume](architecture.md#resume) needs neither the envelope nor the original input.

The operation omits the source path and plaintext root CID. The public `--name` and group path can disclose information. Encrypted puts return `urls.piece` for ciphertext and omit `urls.browser` and `resource.url`. They never create a share link automatically.

### How `get` decrypts

[`filecoin get`](../../packages/filecoin-cli/src/handlers/get.ts) decrypts by default. Local refs and known CIDs use the first saved copy's provider. Other CIDs and share links go through filecoin-api's `/get/{cid}`.

| Target                    | Verification and disk use                                                                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ref or encrypted root CID | Stream the provider's `/ipfs` CAR, verify blocks against the encrypted root, and pass the envelope to the decryptor. Only the plaintext needs staging.                                                                 |
| PieceCID                  | Stage the entire `/public` response, verify its PieceCID, and index the CAR. Read the root file by block offset, checking its CIDs even when blocks arrive out of order. Allow space for both the piece and plaintext. |
| `#v1/` share link         | Check the Access key and any signed Delivery before downloading the root. Resolve the piece key against the envelope labels without a session.                                                                         |

For a known encrypted resource, the CLI checks for Grants before downloading. For an unknown CID it probes up to 1 MiB of the root file for an FEE header with the CAR content type. [Detection](../../packages/encryption/src/envelope/header.ts) alone authenticates nothing. During decryption the resolver checks the labels and selects a covering Grant. FEE verifies each chunk, and the [unpacker](../../packages/encryption/src/car/unpack.ts) checks the inner nodes and leaves against their CIDs. It rejects unsafe paths, symlinks, duplicate or unused metadata nodes, and unexpected block order.

[`decryptTo`](../../packages/filecoin-cli/src/storage/decrypt.ts) checks free space for the restored tree, including repeated files. It stages output beside the destination with POSIX modes `0700` for directories and `0600` for files. Windows doesn't enforce those modes. The CLI publishes the output only after the outer download, final tag, and inner CAR all check out. A failed check discards the staged plaintext.

`--output` chooses the destination. Otherwise, when decrypting with a Grant, the CLI restores the original name. That name can appear in the result or an `output_exists` error. A share link defaults to `./<rootCid>` so the sender cannot choose that name. `--no-decrypt` needs no Grant and keeps the envelope for a root or ref, or the stored CAR for a PieceCID. Share links reject `--no-decrypt`.

### Share links open one upload

[`filecoin share`](../../packages/filecoin-cli/src/handlers/share.ts) authenticates the header and first FEE chunk before sharing. A known root lets the CLI verify the leading blocks and stop. If a managed root isn't indexed, it tries the saved piece. An unknown PieceCID or an out-of-order managed piece requires a full download and PieceCID check. A valid prefix alone cannot verify the rest of the upload. Share only uploads you recognize.

[`createShare`](../../packages/encryption/src/share/create.ts) wraps the piece key for a fresh key pair. The Access key is that pair's private key. A plain piece grant needs no further signed claim, so `maxdepth=0` still permits sharing public ciphertext.

```text
https://filecoin.page/#v1/<encrypted-root-cid>&d=<payload>[&k=fak1_<key>]
```

- **Open link.** The default includes `k`. Anyone with the link can decrypt the upload. The browser omits the fragment from HTTP requests, but the viewer can read it. An open link cannot be revoked.
- **Restricted link.** `--restricted` returns the Access key separately. Send it through another channel. The recipient supplies `FILECOIN_ACCESS_KEY` or `--access-key-file <path>` to `get`. Use `-` to read from stdin. The ciphertext remains public.

`--viewer-url` overrides `FILECOIN_VIEWER_URL`. When creating a link, the CLI [requires HTTPS](../../packages/encryption/src/utils.ts) except on loopback hosts. When reading a link, `get` uses the fragment and downloads from the configured API. The [link parser](../../packages/encryption/src/share/link.ts) accepts up to 8,192 base64url characters in `d`. It reads a plain piece grant or a signed Delivery, which can expire. The CLI writes plain piece grants. Avoid `--debug` with share URLs or Grants because positional arguments can appear in logs.

[`filecoin.page`](../../apps/filecoin-page/src/app/share-archive.ts) opens the archive and decrypts file ranges on demand. On [`/unlock/{cid}`](../../apps/filecoin-page/src/app/owner.ts), the owner can use a wallet instead. The gateway looks up the group key commitment, compares two signatures if the commitment is missing or mismatched, and authenticates the archive metadata before creating an open link for the root's origin.

### Private data sets gate the ciphertext too

[`filecoin-pin add --private`](https://github.com/filecoin-project/filecoin-pin/blob/v3.0.0/documentation/encryption.md#reading-private-uploads) sets `read=restricted`. The provider requires a signed presentation in `Authorization: FOC-Grant <presentation>` on `/download/<cid>`. The `filecoin` CLI doesn't implement this retrieval path or filecoin-pin's `&s=` provider hints. [Issue #221](https://github.com/filecoin-project/agents/issues/221) tracks support.

At [Curio `0e6a710`](https://github.com/filecoin-project/curio/blob/0e6a7100ea7c995c43775829914e6c41bb5f5541/market/retrieval/piecehandler.go#L96-L135), the PieceCID works without an index. A root or block CID needs the private block index. Without `withIPFSIndexing`, a new restricted upload gets neither that index nor an IPNI announcement.

With indexing, [Curio advertises](https://github.com/filecoin-project/curio/blob/0e6a7100ea7c995c43775829914e6c41bb5f5541/tasks/indexing/task_pdp_v0_ipni.go#L292-L315) only the PieceCID v2 multihash for a restricted-only piece, using `0x0922` and `/download`. A piece also stored openly keeps the public `0x0920` advertisement. For a restricted root CID, look up the owner's restricted data sets. A PieceCID advertisement can locate a provider but grants no access.

## The encryption package

[`@filecoin-project/encryption`](../../packages/encryption/README.md) runs in Node.js and browsers. The CLI supplies the filesystem walk and output sink. The gateway supplies a random-access source. Both use the same inner layout, label checks, and key resolvers. The [compatibility tests](../../packages/encryption/test/golden.test.ts) use [pinned filecoin-pin fixtures](../../packages/encryption/test/fixtures/filecoin-pin/NOTICE.md).

A direct resolver caller must clear the returned piece key. The streaming helpers clear it when the stream ends, fails, or is canceled. [`openArchive`](../../packages/encryption/src/archive.ts) keeps it for range reads until `close()`. Package errors use stable codes and omit plaintext paths and CIDs.

### Size and work limits

| Layer                                                                                                                         | Limit                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [Stored piece](architecture.md#known-limits)                                                                                  | 1 to 68,182,605,824 bytes (63.5 GiB maximum), including the outer CAR and encryption overhead                |
| FEE                                                                                                                           | 1 MiB header, 64 GiB encoded object for scheme 2                                                             |
| [Inner CAR](../../packages/encryption/src/internal/car-blocks.ts)                                                             | 128-byte header cap for the 59-byte profile header, 1 MiB per raw leaf                                       |
| [Layout](../../packages/encryption/src/car/layout.ts)                                                                         | 1,024 bytes per name, 4,096 per path, depth 1,024 including shards and file nodes                            |
| Default tree budgets                                                                                                          | 16 MiB for the header and DAG-PB sections, 128 MiB for all paths, 1,000,000 visits                           |
| Default input and restore                                                                                                     | 64 GiB of logical file bytes, counting repeated content at each destination                                  |
| Archive reads                                                                                                                 | 8 MiB per batch by default. Reading individual files avoids the full-tree restore limit.                     |
| [`filecoin.page` PieceCID origins](../../apps/filecoin-page/src/piece/piece.ts)                                               | 2 GiB by default for whole-piece verification. This cap doesn't apply to root CID or share-link range reads. |
| [filecoin-pin 3.0.0 CAR downloads](https://github.com/filecoin-project/filecoin-pin/blob/v3.0.0/src/common/ipfs-car-fetch.ts) | Upload limit plus 64 MiB                                                                                     |

Deduplication can make a small CAR restore to a much larger tree. If a writer raises `maxMetadataBytes`, readers need the same budget. Restoring more than 64 GiB also requires a sufficient `maxOutputBytes`. Callers can cap the entry count separately.

The separate [`viewer.filecoin.cloud` viewer](https://github.com/FilOzone/filecoin-encryption-viewer#readme) caps archives at 10,000 entries. If a gateway ignores `Range`, the viewer buffers a whole response only up to 256 MiB on desktop or 128 MiB on mobile. When it must save in memory, the limits are 512 MiB and 256 MiB respectively.

## Open questions

When will [filecoin-pin](https://github.com/filecoin-project/filecoin-pin/blob/v3.0.0/src/common/group-key.ts) and the [Pay console](https://github.com/FilOzone/filecoin-pay-explorer/blob/main/apps/explorer/src/utils/groupKeyGrant.ts) skip malformed `foc/kc` values? Both can select a group whose data sets agree on a malformed commitment. Keysmith can then reject it during derivation. This package skips that group as `bad-commitment` and considers the next valid one.
