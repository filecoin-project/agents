# filecoin CLI architecture

The [`filecoin` CLI](../../packages/filecoin-cli/README.md) stores a file or folder as one Filecoin piece. A PieceCID identifies the stored bytes. When the piece holds a content-addressed archive (CAR), the root CID identifies the UnixFS file or folder inside it. A local `res_…` reference ties the content to the copies this CLI stored.

## Overview

The CLI signs storage requests with a session key. The wallet owner approves the key and funds storage in the [Filecoin Pay console](https://pay.filecoin.cloud/console). Curio providers submit storage transactions and pay gas. The CLI reads the chain and never submits a transaction itself.

```mermaid
flowchart LR
  owner([Wallet owner]) --> console[Filecoin Pay console]
  console -- approval and funding --> chain[(Filecoin chain)]
  cli[filecoin CLI] -- signed requests --> curio[Curio providers]
  curio -- storage transactions --> chain
  cli -- account and commit checks --> chain
  cli -- lookups and retrieval URLs --> api[filecoin-api]
  api -- redirects downloads --> curio
  cli -- downloads --> curio
  cli --- local[(config.json, state.db, staging)]
```

- `put` uploads once. A second provider pulls the piece from the first. If replication fails, the result can contain [one confirmed copy](#second-copy).
- `get` verifies downloads against a PieceCID or a root CID. `share` gives someone access to one encrypted upload.
- `ls`, `inspect`, and `datasets` read filecoin-api's index. `delete` checks copies on chain before scheduling removal.
- `put` and `delete` save checkpoints in SQLite. [Resume](#resume) checks which changes took effect before sending another request.

## Modules

Paths below start in [`packages/filecoin-cli/src`](../../packages/filecoin-cli/src).

| Module                                                          | Responsibility                                                                                                                                                                         |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`, `cli.ts`                                             | Run [clipact](https://github.com/hugomrdias/agents/tree/main/packages/clipact) and register commands, globals, the config store, skills, updates, and error handling.                  |
| `commands/`, `globals.ts`                                       | Declare input and output schemas, flags, environment variables, secrets, errors, and side effects. clipact derives help, validation, completions, and `schema` from them.              |
| `handlers/`                                                     | Load the requested command's implementation. `context.ts` builds the app and resolves accounts, resources, and operations. `targets.ts` and `pieces.ts` share lookup and output logic. |
| `auth/`                                                         | Build console links, check approvals and scopes, and manage session keys and Grants.                                                                                                   |
| `storage/jobs.ts`, `storage/secondary-copy.ts`                  | Run and resume uploads, replication, and removals.                                                                                                                                     |
| `storage/synapse.ts`, `storage/upload-streaming.ts`             | Implement `StorageBackend` with [synapse-core](https://github.com/FilOzone/synapse-sdk/tree/master/packages/synapse-core) and stream uploads with native CommP hashing. Tests substitute a fake backend. |
| `storage/commp.ts`                                              | Compute and verify PieceCIDs through `@hugomrdias/commp-native`, using the native N-API addon with WASM fallback.                                                                      |
| `storage/get.ts`, `storage/piece-decrypt.ts`, `storage/dag*.ts` | Fetch HTTP responses, verify pieces, and walk UnixFS archives. `decrypt.ts` handles decryption and `files.ts` publishes output.                                                        |
| `api.ts`, `storage/urls.ts`                                     | Call filecoin-api through `@filecoin-project/api-client` and build retrieval URLs.                                                                                                     |
| `state/`                                                        | Migrate SQLite tables, page through records, and lock operations.                                                                                                                      |

Bun installs the workspaces from [bun.lock](../../bun.lock) with the [isolated linker](../../bunfig.toml). The [root catalog](../../package.json) shares dependency versions across workspaces. The Zod override keeps one copy in the CLI bundle.

The CLI bundles the compiled JavaScript from UnixFS, CAR, encryption, and the API client. Turborepo builds these libraries before the CLI. The [CLI TypeScript project](../../packages/filecoin-cli/tsconfig.json) references their build configurations so `bun check -b` can check the CLI before the libraries emit files.

Command definitions import small helpers, including the share viewer URL validator and viem's unit helpers for USDFC amounts. The [npm build](../../packages/filecoin-cli/scripts/build.ts) checks that the startup chunks exclude handlers, synapse-core, and the rest of viem. `--help`, `--version`, and `schema` run without loading a handler. `appFor` builds one `App` per invocation. Its `db()` opens SQLite on first use, so `status` and `logout` need no database.

## Configuration

Each network has its own saved session. `config.ts` and `commands/shared.ts` resolve settings in this order.

| Setting             | Sources, highest priority first                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| Network             | `--network`, `FILECOIN_NETWORK`, `config.json`, `calibration`                                                   |
| Signing credentials | A key from `--session-key-file <path>` or `FILECOIN_SESSION_KEY` with its owner address, then the saved session |
| Grants              | Repeated or comma-separated `--grant` values, `FILECOIN_GRANT`, then saved Grants                               |
| RPC endpoint        | `FILECOIN_RPC_URL`, then the chain's fallback transport                                                         |
| Console             | `FILECOIN_CONSOLE_URL`, then `https://pay.filecoin.cloud`                                                       |
| API                 | `FILECOIN_API_URL`, then `https://api.filecoin.io`                                                              |

A credential override needs a key and the wallet address (`--root-address` or `FILECOIN_ROOT_ADDRESS`). Supply the key through either a file or the environment. clipact rejects both together. `login`, `grants request`, and `grants import` operate on saved keys and reject an override key. A Grant override replaces the saved set for that invocation of `put`, `get`, `share`, `status`, or `grants ls`.

The RPC, console, and API URLs are environment-only globals. `filecoin doctor` shows the resolved settings, their sources, the [storage folder](#local-state), and the cached update status. It checks SQLite and gives the RPC endpoint 10 seconds to respond.

`status` reads the wallet's balances, rails, data sets, and scope expiries on chain. It reports a missing or pending session as a state.

## Login

`auth/login.ts` builds the links and reads approvals. `handlers/login.ts` decides whether to reuse, update, or replace a key.

```mermaid
sequenceDiagram
  participant CLI as filecoin login
  participant Cfg as config.json
  participant Owner as Owner in the Pay console
  participant Reg as SessionKeyRegistry
  CLI->>Cfg: Save new key, requested scopes, and current block
  CLI->>Owner: Provide setup link with session address
  Owner->>Reg: Approve scopes and expiry
  CLI->>Reg: Find authorizations since the saved block
  Reg-->>CLI: Authorizing wallet
  CLI->>Reg: Read scope expiries for wallet and key
  CLI->>Cfg: Save owner and earliest granted expiry
```

The private key stays in `config.json`. The `/console/setup` link includes the network, session address, scopes, name, and optional lifetime and Grant parameters. New keys default to the name `filecoin-cli` and a 30-day approval. The default scopes are `createDataSet` and `addPieces` for uploads and `schedulePieceRemovals` for deletion.

**Waiting for approval.** When approval is needed, an interactive `login` opens the console and polls every three seconds for up to 600 seconds. `--no-open`, `--no-wait`, and `--timeout` change those defaults. The CLI never opens a browser for agents. Unless agents pass `--wait`, they get `login_pending` with the approval link and a `login --check` step.

For a new key, `findAuthorizers` scans `AuthorizationsUpdated` events in 300-block windows from the saved `fromBlock`. It matches the signer locally and returns the most recent authorizing wallet first. Once the owner is known, the CLI reads expiries directly. Partial approval saves the session and returns `permission_denied` with the missing scopes. The owner can approve them or the caller can keep just the live scopes.

**Reusing a key.** Bare `login` resumes a pending request or reuses a fully approved session. `--check` only checks the saved key. It never waits, creates a key, or changes the request. With no saved key it returns `auth_required`. An expired key returns `session_expired`.

- While any scope is live, `login` keeps the same key and its Grants. Explicit `--scopes` preserves live permissions and can add scopes or drop unapproved ones.
- Changing `--name` or `--days` requests approval again. So does an explicit lifetime that extends the earliest expiry by more than an hour. When waiting for a renewal, the CLI checks for an expiry change.
- With no saved key or no remaining live scopes, `login` generates a key. To replace a live key, run `logout` and then `login`.

Before a put, delete, or unfinished resume, `requireSession` checks the required scopes on chain. Missing or expired scopes return `session_expired`. A saved key gets a login step for the same network. For an override key, the owner must renew it or supply another key.

**Funding and revocation.** Only the wallet owner can fund the account or approve Warm Storage. Setup links request unlimited approval. When a deposit is needed, the funding link includes the deposit and a positive target balance after debt. `status` always includes the console home for an active session and adds a funding link when needed.

`logout` removes the local session. The key stays valid on chain until it expires or the owner revokes it. The CLI keeps the address, known owner, and expiry in `forgotten.<network>` so another `logout` can repeat the revoke link. Saving or updating a session clears that record.

Set `FILECOIN_CONSOLE_URL` to the [web app](../../apps/filecoin-app/README.md#setup-links) origin to use its dashboard. The router maps `/console` to `/dashboard`, `/console/setup` to `/dashboard/setup`, and `/console/session-keys` to `/dashboard/session-keys`. It keeps the query parameters. For a revoke link, the app checks the requested key against the connected wallet on the specified network before offering revocation.

Console links include `utm_source=filecoin-cli`, `utm_medium=cli`, the flow in `utm_term`, and the detected agent, `human`, or `automation` in `utm_content`. `DO_NOT_TRACK=1` or `FILECOIN_TELEMETRY=0` omits the tags.

### Grants for encrypted uploads

On-chain scopes authorize storage operations. A [Keysmith format 2 Grant](encryption.md#the-owner-wallet-signs-and-a-session-key-opens-a-grant) lets a session key open the owner's group key or a subtree. Both the [production console](https://github.com/FilOzone/filecoin-pay-explorer/pull/630) and the web app issue these Grants. The app verifies the session key's signature before offering any step. For a combined request, the Grant expires with the earliest requested permission. A Grant-only link omits `scopes` and lets the owner choose the expiry.

`login --encrypt` requests the whole group key. `--group <path>` requests a subtree and implies `--encrypt`. The setup link adds the public key, its signature, the requested node, and `maxdepth=0`. The CLI saves these as `grantRequest` so a pending login can reuse them. A replacement key requests the pending node or the widest saved Grant.

After approval, an interactive user pastes the Grant at the prompt. An agent confirms the key with `login --check` and imports the Grant with `grants import`. A noninteractive `login` can finish approval without collecting a Grant. On a live key, `login --encrypt` accepts a covering Grant or continues a matching pending request. Otherwise it directs the caller to `grants request`.

The `grants` commands work offline with an approved session.

| Command          | Behavior                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `grants request` | Save a request and build a Grant-only link, even for renewal. Without a completed paste, return `grant_pending` with the link and import step.                                 |
| `grants import`  | Accept positional Grants, `--grant`, or a terminal paste. Ignore `FILECOIN_GRANT` so an override cannot silently become permanent. Validate the entire batch before saving it. |
| `grants ls`      | Report each Grant's source and state (`valid`, `expired`, or `refused`). For a saved session without overrides, also report any pending request and its console link.          |

Import checks the owner, network, session key, expiry, and group key ID. Live saved Grants pin the group key. Expired ones do not. Under the config lock, `updateSession` checks that the saved session still matches and keeps the longest-lived Grant for each node. A new Grant clears the request if it covers the requested node or the owner narrowed the request to a subtree. Reimporting an unchanged Grant leaves a pending renewal open.

## The put flow

`filecoin put <path>` chooses the stored format before selecting providers. All data sets carry `source=filecoin-cli`. A provider can reuse a data set only when its metadata matches, so raw files, plain CARs, and encrypted CARs under different group keys use separate data sets.

| Input                           | Stored bytes                  | Additional data set metadata                        | Browser link               |
| ------------------------------- | ----------------------------- | --------------------------------------------------- | -------------------------- |
| File or folder                  | UnixFS CAR                    | `withIPFSIndexing`                                  | Root CID via filecoin.page |
| File with `--raw`               | Original file                 | None                                                | PieceCID via the provider  |
| File or folder with `--encrypt` | UnixFS CAR of `encrypted.fee` | `withIPFSIndexing`, `foc/enc`, `foc/gkid`, `foc/kc` | None                       |

Every piece has a public `name`. CARs also carry `ipfsRootCID`. A single file sits at the root of its CAR without a wrapper directory. A raw upload has no root CID.

`storage/urls.ts` builds [retrieval URLs](retrieval.md) relative to `FILECOIN_API_URL`. `urls.piece` uses `/get/<pieceCid>?network=<net>` for the stored bytes. For plain uploads, `urls.browser` and `resource.url` use the root CID if available, otherwise the PieceCID, with `browser=true`.

The CLI reports early URLs in `link` progress after parking a raw file or sending a CAR commit. Early piece links include `provider=<id>` so the API can redirect before its index catches up. Root browser links go straight to filecoin.page. Final links omit the hint so the API can rank the copies.

### Encrypted puts

`--group <path>` implies `--encrypt`. Neither works with `--raw`. The CLI uses [`@filecoin-project/encryption`](../../packages/encryption/README.md) to wrap the input in a [Filecoin Encryption Envelope (FEE)](encryption.md#an-encrypted-upload-is-a-car-inside-a-car).

1. **Select a Grant.** Before reading the input, `grantForPut` looks for a Grant on the requested group or an ancestor. Without `--group` it uses a whole-key Grant or the only available group. Missing, expired, insufficient, or ambiguous coverage returns `grant_required`. For ambiguous groups, `details.groups` lists the choices.
2. **Plan and price.** `planInnerCar` builds a metadata-first CAR plan. The CLI checks the source size and then the planned size, each with `wrapOverhead` for encryption and the outer CAR. It quotes this upper bound before writing ciphertext. Insufficient funds at this point leave no staged file or operation.
3. **Encrypt.** `storage/encrypt.ts` checks the group key commitment against the payer's data set metadata and checks free space with `statfs`. It streams the envelope to `staging/<op_id>/encrypted.fee`. The [second pass](encryption.md#how-put---encrypt-stages-an-upload) checks each file against the plan without locking the source. Each encryption draws a fresh salt, so resume needs those exact bytes.
4. **Save the operation.** The input records the public name (`--name` or `encrypted.fee`), original kind, group, and encryption metadata. It omits the source path and plaintext root CID. If staging or saving the operation fails, the CLI attempts to remove the staged file.
5. **Upload the envelope.** The regular CAR flow packs `encrypted.fee`, selects providers again, and prices the measured outer CAR. Each copy names the encrypted root. After completion the CLI tries to remove the staged envelope.

The public name and group can reveal information about the upload. The encrypted walk reports rejected entries by count and kind to keep names inside the input private.

### Phases and checkpoints

`storage/jobs.ts` records the phase separately from execution status. Status moves from `pending` to `running`, then to `completed` or `failed`. A failure preserves the phase and checkpoint.

```mermaid
stateDiagram-v2
  [*] --> queued: save operation
  queued --> packing: CAR
  packing --> storing: save root CID and size
  queued --> storing: save raw PieceCID and size
  storing --> committing: piece parked
  committing --> copying: first commit confirmed
  copying --> done: save confirmed copies
```

1. **Identify the upload.** [CAR packing](#car-packing) gives the root CID and exact stored size. For a raw file, `calculatePieceCid` in `storage/commp.ts` computes the PieceCID before upload.
2. **Choose providers.** By default, `selectReachableProviders` requires an endorsed primary and prefers a matching data set. With `--provider`, the CLI looks up that provider and checks for Warm Storage approval and an active proof of data possession (PDP) product. It skips the ping and endorsement requirement. The CLI also selects a [second provider](#second-copy) when available.
3. **Check funding.** The CLI [prices the copies together](#what-a-put-costs). On success, it saves the placements, including provider ID, service URL, payee, and any existing data set IDs. On `insufficient_funds` it returns a console funding link and leaves placement open for the next attempt.
4. **Store the bytes.** For raw files, `SP.hasPiece` skips an upload if the provider already has the piece. Only a 404 means it is missing. For CARs, `uploadPieceStreaming` in `storage/upload-streaming.ts` computes the PieceCID as it streams the bytes to the provider. Both paths wait for the provider to park the piece before recording `stored` and the PieceCID.
5. **Sign and send.** The session key signs an add-pieces or create-and-add commit. The payer is the owner's wallet and the payee is the registry's `provider.payee`. The CLI saves the signed commit, including its nonce, before `SP.submitCommit` sends it to Curio. It then saves and reports the transaction hash.
6. **Confirm.** synapse-core reads the data set and piece IDs from the receipt. If the receipt wait times out, it checks the payer's nonce on the Filecoin Warm Storage Service (FWSS) contract.
7. **Replicate and finish.** After the first confirmation, the CLI tries the second copy. One SQLite transaction saves the resource and its confirmed copies and marks the operation complete.

### Second copy

`storage/secondary-copy.ts` excludes the first provider and any failed providers. The second provider must be approved and reachable, but need not be endorsed. `--provider` fixes only the first provider.

The CLI signs and saves a separate commit for the second provider. `SP.waitForPullPieces` asks that provider to fetch `/public/<pieceCid>` from the first using the commit's signed `extraData`. Once the piece is parked, the CLI records `pulled`, submits the commit, and waits for confirmation.

- Before submission, a failed attempt can move to another provider, up to three attempts. A rejected commit (`commit_rejected`) also permits another attempt because the nonce remains unused.
- If a submission might have succeeded, the operation fails so resume can check the nonce. Abandoning that commit could leave the payer with an untracked copy.
- If no provider remains, the put completes with one copy and a `missing_copy` warning. Compare `requestedCopies` with `resource.copies`. `copyFailures` records failed attempts even if a later one succeeded.

### What a put costs

FWSS charges each data set through a payment rail. A nonempty data set has a flat monthly fee plus a rate for stored bytes. Removing the last piece stops the rate. The lifecycle reserve stays locked until termination.

`storage/synapse.ts` calls `calculateUploadCosts` for all placements together so it counts the payer's available funds once. It also prices each placement separately for `cost.copies`. The dry run distinguishes the change to the account from the total rate of the affected data sets.

| Estimate                                   | Meaning                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `rateIncreasePerMonth`                     | Increase in the account's monthly burn rate, computed from the per-epoch change.                                    |
| `ratePerMonth`                             | Combined monthly rate of the affected data sets after the put, including flat fees.                                 |
| `lockup`                                   | Rate increase over the lockup period, plus new reserves and reserve top-ups. Each copy reports its `reserveLockup`. |
| `availableFundsAfter`                      | Available funds less the lockup, with a minimum of zero.                                                            |
| `burnRatePerMonthAfter`, `runwayDaysAfter` | Account burn rate after the put and the whole days the remaining funds cover. A zero rate omits runway.             |

For example, on Calibration on 2026-12-09, a new data set charged 0.12 USDFC per month plus 2.5 USDFC per TiB per month. A 170-byte raw upload that created two data sets added about 0.24 USDFC per month. The 30-day rate lockup and two 0.5 USDFC reserves locked about 1.24 USDFC. Adding the first piece to an existing empty data set restores the flat fee without creating a data set.

`new_data_set` warns about each new data set. A dry run reports `one_copy` if it cannot find a second provider. A completed put reports `missing_copy` if replication fell short. `put` logs warnings on stderr and includes them in the result. Creating a data set requires no separate prompt.

### CAR packing

`storage/dfs-car.ts` uses [`@filecoin-project/unixfs`](../../packages/unixfs/README.md) with the `unixfs-v1-2025` profile, CIDv1, raw leaves, and 1 MiB chunks. A single chunk can be the root. Larger files use a UnixFS file node. Directory sharding depends on encoded size.

`storage/pack.ts` walks sorted entries. It skips dot-prefixed entries inside folders unless `--include-hidden` is set. The flag also applies to encrypted puts, dry runs, and resume. A dot-prefixed input itself is eligible either way. The walk rejects symlinks, special files, and entry names containing a backslash. The input itself cannot be a symlink.

A root-first CAR needs the root CID before the CLI can send its first block. The packer reads the source in two passes.

1. **Plan.** Keep dag-pb nodes, including directories and HAMT shards, in memory. Record raw leaf lengths and source locations. Walk the reachable DAG to calculate the exact CAR size.
2. **Stream.** Write the CARv1 header and visit each block once in depth-first order (`dups=n`). Read leaves from the source with bounded read-ahead and verify each against its CID. A short read or changed hash returns `source_changed`.

Repeated content can reference one stored block many times. The deterministic order lets resume rebuild the same CAR without saving a plain CAR on disk. Memory grows with the DAG and file count.

### Resume

`filecoin operations resume <id>` resolves the operation in the current account. For a completed operation it reconstructs the result from local records without signing again. Otherwise it checks the required scopes, acquires the operation lock, and reports the ID through `ctx.checkpoint`.

| Saved state                 | What resume does                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CAR upload incomplete       | Rebuild the plan, compare any saved root CID, and upload again. An encrypted put reads the staged envelope. If it is gone, `staging_missing` requires a new encrypted put. |
| CAR stored or commit signed | Skip packing and upload. The original source and staged envelope are no longer needed.                                                                                     |
| Raw file                    | Read the file and recompute its PieceCID even when `stored` is set. A mismatch returns `source_changed`. Skip transfer if already stored or present on the provider.       |
| Signed commit               | Check the FWSS nonce. If the commit landed, recover its IDs. Otherwise wait on the saved transaction hash or resend the same signed commit.                                |
| Second copy started         | Check its own commit and reuse a completed pull.                                                                                                                           |
| Removal started             | Continue the [delete flow](#the-delete-flow) from each copy's saved state.                                                                                                 |

FWSS accepts a payer's add-pieces nonce once. Reusing the signature protects against a lost submission response and a late first transaction ([#1](https://github.com/filecoin-project/agents/issues/1)). A reverted primary commit or one that added no piece returns `commit_rejected` and clears the hash. Resume checks the nonce again before resubmitting.

A failed job keeps its checkpoint and offers a resume step. Input validation and the initial funding check for an encrypted put can fail before an operation exists. Older operations missing the storage format, removal list, or supported commit structure require a new command.

### Dry run

`put --dry-run` inspects the input without signing, uploading, or creating an operation. Raw files use their file size. Plain CARs run the planning pass and report the root CID. Encrypted puts plan the inner CAR and include overhead in the size estimate. They produce no ciphertext or root CID.

`estimate.authorization` reports `ready`, `login_required`, `login_pending`, `scopes_missing`, or `grant_required`. With an available session, the CLI can select providers and quote costs even if signing scopes are missing. Encrypted estimates need a matching Grant to price the correct data sets.

### Cancellation

On SIGINT, SIGTERM, or SIGHUP, clipact aborts `ctx.signal`. The CLI passes the signal to the viem client, provider requests, receipt waits, and file streams. `runOperation` records an interrupted job as failed and preserves its checkpoint. clipact reports `interrupted` with the latest resume step and re-raises the signal. The shell sees exit code 130, 143, or 129 respectively.

## The get flow

`handlers/get.ts` checks for a share link first. Otherwise, a ref or locally known CID uses the first saved copy's provider. Local lookups need the current account. A bare CID with no credentials or no local match goes through filecoin-api's [retrieval route](retrieval.md). A ref exists only in local state.

| Target                               | Source                                                             | Verification and output                                                                    |
| ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| CAR ref or root CID                  | Provider `/ipfs/<rootCid>`                                         | Verify blocks from the root and extract the UnixFS file or folder.                         |
| Raw ref or PieceCID                  | Provider `/public/<pieceCid>` or IPNI provider `/piece/<pieceCid>` | Hash the stored bytes against the PieceCID. A plain CAR stays a CAR.                       |
| Encrypted ref, root CID, or PieceCID | Same route as the corresponding plain target                       | Verify the outer content, authenticate the envelope, and extract the inner file or folder. |
| `#v1/` share link                    | filecoin-api lookup of the encrypted root CID                      | Verify the link and decrypt with the share key. No login or Grant is needed.               |

**HTTP responses.** Both piece and root downloads use `fetchContent` in `storage/get.ts`. The CLI uses the HTTP response to report the final `url` after redirects and read `Retry-After`. It preserves the `Accept` header across redirects. HTTP 429 maps to `rate_limited` with `retryAfterSeconds` for a positive numeric value. A 404 maps to `not_found`. Other HTTP and network failures map to `service_unavailable`.

A provider may serve the piece before Curio indexes its root. For a managed root, a 404 offers a retry in 60 seconds or a separate `get <pieceCid>`. Unlike `share`, `get` has no automatic fallback to `/public`. For a share link, only a 404 after a redirect to a provider's `/ipfs/` path gets the indexing retry.

**Pieces.** After the HTTP checks pass, `getPiece` in `storage/piece-decrypt.ts` streams the response to a temporary file beside the output. It hashes each chunk with synapse-core's `Piece.hasher()`. When checking for encryption, it also indexes CAR sections with `CarIndexer` in the same pass. A PieceCID mismatch returns `verification_failed` before publication or decryption.

For an encrypted piece, `decryptPieceCar` reads the verified copy by block offset. This works even if the CAR lists blocks out of order. It checks the single root against any saved root CID, verifies the file DAG, and streams its bytes to the decryptor. In detection mode, a plain piece stays in its stored form.

**Roots.** `downloadDag` in `storage/dag.ts` requests `application/vnd.ipld.car;version=1;order=dfs;dups=y`. It walks the stream from the expected root, verifies each block against its CID, and follows only verified links. It checks UnixFS file sizes and supports directories and HAMT shards. It writes the output as the blocks arrive without saving the CAR.

- If the response declares `dups=y`, every occurrence of a block must arrive. Otherwise the walker can reuse earlier nodes, read chunks back from staged files, or copy a finished file. It cannot reconstruct omitted ciphertext from decrypted output.
- [`@filecoin-project/car`](../../packages/car/README.md) limits a CARv1 header to 64 KiB and a section including its CID to 8 MiB. Malformed framing, unexpected block order, missing blocks, and hash mismatches return `verification_failed`.
- Symlinks, empty names, `.`, `..`, path separators in names, and paths outside the output tree return `unsafe_path`.

**Decryption.** For a known encrypted resource, `get` checks for a session and Grants before downloading. For an unknown CID it probes up to 1 MiB of a root file for an FEE envelope before requesting Grants. `--no-decrypt` skips the Grant check and keeps the envelope for a root or the stored CAR for a PieceCID.

`decryptTo` in `storage/decrypt.ts` checks disk space and stages the plaintext while the encryption package authenticates each chunk and verifies inner blocks. On Windows, the unpacker rejects reserved device names before it creates the output tree. The writer requests mode `0700` for directories and `0600` for files. Windows does not enforce these Unix permissions. Publication waits for both the outer download and [decryption](encryption.md#how-get-decrypts) to finish. A late failure discards the staged output.

**Share links.** The CLI checks the link, Access key, and any Delivery signatures and expiry before downloading through `FILECOIN_API_URL`. It never uses the viewer as the download source. Restricted links need `FILECOIN_ACCESS_KEY` or `--access-key-file`. Share links always decrypt and reject `--no-decrypt`.

**Output.** An explicit `--output` takes priority. The CLI checks it before any download. Otherwise it uses the managed resource name, adding `.car` for a stored CAR requested by PieceCID. An unknown plain CID defaults to the target text. Grant-based decryption restores the original name. Share links use the root CID so the sender cannot choose the destination name.

`size` counts bytes written to the final output, including every copy of a repeated file. For a decrypted piece this is the plaintext size. For a piece kept as stored it is the piece size.

`claimOutput` checks with `lstat` and rejects existing entries, including dangling symlinks, with `output_exists`. Each download stages in a unique `.filecoin-partial-*` directory. `publishStaged` uses a hard link for regular files where possible. For directories or when hard links are unavailable, it checks again before renaming. On POSIX, another process can still create an entry between that check and the rename.

## The share flow

`filecoin share <target>` creates a link for one encrypted upload. `handlers/share.ts` checks the session and Grants before making a request. A known plain upload returns `decrypt_failed` with reason `not-encrypted`.

1. **Find the envelope.** A managed ref or root CID tries `/ipfs/<rootCid>` and falls back to `/public/<pieceCid>` on 404. A managed PieceCID goes straight to `/public`. Unknown CIDs use filecoin-api.
2. **Verify the prefix.** With a known root, `readRootFilePrefix` verifies the leading blocks against the root and its links. For a PieceCID absent from local state or an out-of-order managed piece, `readPiecePrefix` stages the whole piece under `staging/share/`, verifies its PieceCID, and reads the prefix by offset.
3. **Authenticate the labels.** `readAuthenticatedHeader` opens FEE chunk zero with the session's Grants. The streaming path then cancels the download. This authenticates the labels and first chunk only. A valid prefix can be reused under another root, so share only uploads you recognize.
4. **Create the link.** `createShare` wraps the derived piece key for a fresh key pair. An open link includes the Access key in its fragment. `--restricted` returns `accessKey` separately for delivery over another channel. Neither kind of link supports revocation.

The viewer defaults to `https://filecoin.page/`. `--viewer-url` overrides `FILECOIN_VIEWER_URL`. The viewer requires HTTPS except on loopback hosts. See [how share links open one upload](encryption.md#share-links-open-one-upload).

## The delete flow

`filecoin delete <target>` schedules removal. Providers remove pieces later at a proving boundary. The `schedulePieceRemovals` scope covers the payer's data sets, including those created by other tools.

clipact asks for confirmation before the handler runs. A noninteractive caller gets `confirmation_required` with a user approval step followed by the agent command with `--yes`. `--dry-run` skips confirmation and reports the chain state of each copy without signing or saving an operation.

| Target                  | Copies considered                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `res_…`                 | Only the resource's local copies. A resource already marked `removal_pending` is invalid.                                                                                 |
| PieceCID or root CID    | Every matching local copy plus all pages of the payer's indexed pieces, excluding removed index entries. A root matching multiple PieceCIDs requires a specific PieceCID. |
| `<dataSetId>/<pieceId>` | The single copy identified by the pair, from the API or local state.                                                                                                      |

`--provider` filters copies before provider lookups. For copies known only to the API, the CLI reads the provider's service URL and the data set's `source`. It checks the payer, `pieceLive`, and scheduled removals on chain. It rejects another payer's data set and skips `already_scheduled` and `removed` copies. No match returns `not_found`. If no matched copy is live, the command returns `invalid_input`.

For each live copy, the operation calls `SP.schedulePieceDeletions`, saves the transaction hash, and waits for `SP.waitForDeletePieces` to verify the removal event. A reverted or ineffective transaction returns `removal_reverted` and clears that hash. Resume checks the chain again before signing another removal and skips completed copies ([#2](https://github.com/filecoin-project/agents/issues/2)).

When all copies are scheduled or skipped, one transaction updates the resources and completes the operation. A resource with surviving copies stays `active` and retains only those copies. Otherwise it becomes `removal_pending` and keeps the copy records. `ls` can still show the piece until the index records removal.

## Piece and data set reads

These commands need the payer's address from a saved session or supplied credentials. They sign nothing and require no live scope. `api.ts` calls filecoin-api under `/v1/{network}` with the command's abort signal and a 30-second timeout. The index can lag the chain by several minutes.

| Command                         | Lookup                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ls`                            | Query `/pieces` by payer. Hide removed pieces unless `--all` is set. Each copy is a separate row.                           |
| `inspect <ref>`                 | Read the local resource, then query `/pieces` by payer and PieceCID. An unindexed put can return an empty `pieces` list.    |
| `inspect <cid>`                 | Query by PieceCID or the CIDv1 root in `ipfsRootCID`. A root matching multiple PieceCIDs returns `invalid_input`.           |
| `inspect <dataSetId>/<pieceId>` | Fetch the piece and its data set in parallel. The data set supplies the payer and provider.                                 |
| `datasets ls`                   | Query `/data-sets` by payer. Hide deleted data sets unless `--all` is set.                                                  |
| `datasets inspect <id>`         | Fetch the data set and its pieces in parallel, then look up its provider if known. Include removed pieces with `--removed`. |

Both list commands support `--provider` and pass API cursors through unchanged. `inspect` includes removed pieces and reads a single page of up to 200 matches. Without a matching index entry, a non-ref target returns `not_found` and suggests a local ref if available. `inspect --check` follows redirects with a HEAD request to `urls.piece`, subject to a 15-second timeout.

The CLI joins copies to local resources by data set ID and piece ID to add `resourceRef`. For non-ref targets, `inspect` includes `resource` when the matches identify exactly one managed resource. `ls` and `inspect` use browser URLs except for known encrypted copies, which link to the stored piece. The CLI omits null fields and a zero `pdpEndEpoch`.

## Local state

`FILECOIN_CONFIG_DIR` overrides the storage folder with an absolute path. clipact defaults to `~/Library/Application Support/filecoin` on macOS, `%LOCALAPPDATA%\filecoin` on Windows, and `$XDG_DATA_HOME/filecoin` elsewhere (normally `~/.local/share/filecoin`).

| Path                                | Contents                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `config.json`                       | Default network, saved sessions, and forgotten key addresses. clipact uses locked, atomic writes with mode `0600`.           |
| `clipact.json`, `update-check.json` | Framework settings and cached update information.                                                                            |
| `state.db`                          | SQLite resources and operations. `state/db.ts` enables write-ahead logging and tracks migrations with `PRAGMA user_version`. |
| `staging/<op_id>/encrypted.fee`     | Ciphertext for a resumable put. The CLI requests mode `0700` for the directory and `0600` for the file.                      |
| `staging/share/`                    | Temporary copies for share requests that need full piece verification.                                                       |

[`SessionSchema`](../../packages/filecoin-cli/src/config.ts) defines the saved key, address, requested scopes, name, lifetime, and creation block. Approval adds the owner and expiry. A session can also hold a pending Grant request, a group key ID, and wrapped Grants. The group key itself never goes into the config.

Account-facing lookups filter by chain ID and lowercase payer. Once a handler resolves an operation in that scope, internal reads and updates can use its ID alone. Neither SQLite table holds file contents or private keys.

- `resources` uses `ref` as the primary key. It stores the kind, name, CIDs, size, optional browser URL, encryption metadata, status, and copies. Each copy identifies a provider, service URL, data set, and piece. `readCopy` accepts the older `serviceURL` spelling and exposes `serviceUrl`.
- `operations` uses `id` as the primary key. It stores the action, optional resource ref, input, checkpoint, status, phase, PID, error, and timestamps. `operations ls` pages by most recent update and supports `--incomplete`.

`acquireOperation` compares the saved execution status and PID in one SQL update. A live holder causes `operation_running`. A dead process's lock can be reclaimed. If the saved PID matches the current process, an in-memory set distinguishes an active call from a stale row after PID reuse.

## Output and errors

clipact chooses the output format in order of precedence.

1. `--json` or `--format json` selects JSON. `--format human` selects text and conflicts with `--json`.
2. `FILECOIN_OUTPUT` sets the format when neither flag is present.
3. Otherwise, a detected agent or non-terminal stdout gets JSON. An interactive user normally sees the command's `human()` output.

A normal machine result is one JSON line on stdout with `data` on success (exit 0) or `error` on failure (exit 1). Chain IDs and byte sizes are numbers. On-chain identifiers and token amounts are decimal strings. Addresses use lowercase. Progress goes to stderr. During a wait, clipact repeats the latest progress event after 15 seconds and every 30 seconds after that.

Optional `next` steps identify who acts. An agent stops at `by: "user"` even if the step includes a command, as a Grant request can. For delete confirmation, the user decision precedes a separate `by: "agent"` step with the approved command.

`sessionKey` and `accessKey` are clipact secrets. They accept environment variables or file flags (`-` reads stdin), never inline key flags. Debug output redacts those fields. It can still show Grant text and positional share links, including an open link's Access key. Keep such invocations out of debug logs.

[`errors.ts`](../../packages/filecoin-cli/src/errors.ts) declares the command errors. `filecoin schema <command>` lists the applicable codes. Errors carry `code`, `message`, `retryable`, and optional `details`.

| Failure                                               | Response                                                                                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing, pending, expired, or partly approved session | `auth_required`, `login_pending`, `session_expired`, or `permission_denied`. Follow the network-specific login steps.                                                |
| Pending or conflicting request                        | `grant_pending` calls for import. `session_conflict` calls for checking the saved key or requesting a Grant separately.                                              |
| Missing or unusable Grant                             | `grant_required` identifies missing coverage. `grant_refused` gives the validation reason. A supplied override must be corrected at its source.                      |
| Download or share verification                        | `verification_failed` identifies invalid content. `decrypt_failed` includes the encryption package's reason. Both `get` and `share` can report these errors.         |
| Unsafe or occupied output                             | `unsafe_path` rejects an archive entry. `output_exists` requires another destination or a user decision about the existing entry.                                    |
| Operation failure                                     | Follow the resume step. Job-specific errors include `details.operationId`. Built-in errors keep their own details. A new `put` or `delete` starts another operation. |
| Local configuration                                   | `config_invalid` indicates a corrupt config. `state_unwritable` indicates a storage failure.                                                                         |

`map-error.ts` translates API 429 responses to `rate_limited`, timeouts to `timeout`, and recognized RPC, network, and server failures to `service_unavailable`. clipact defaults these to retryable for read-only or idempotent commands. Jobs wrap errors with recovery steps. An unrecognized error outside a job becomes `internal_error`.

## Known limits

- A stored piece must fit between 1 and 68,182,605,824 bytes (63.5 GiB). The limit applies to the complete CAR, including encryption overhead, or to the exact bytes of a raw file. For example, an empty file fails with `--raw`. The CLI also rejects oversized source totals before packing, even if deduplication could shrink the CAR.
- CAR uploads need two passes and cannot skip a transfer by PieceCID. An unfinished encrypted put can retain its staged envelope indefinitely.
- The filecoin-api index and Curio's IPFS index can lag a commit independently. `inspect --check` probes the piece URL only. It does not verify a folder's files or the browser gateway.
- A long-pending login can require a large event scan. `status` reads rails and data sets on chain, so large accounts can be slow.
