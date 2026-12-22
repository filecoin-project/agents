# filecoin-cli

`filecoin` is a prototype command-line interface for Filecoin. It stores a file or a folder as two copies on two Curio providers and returns retrieval URLs on [filecoin-api's `/get/{cid}` route](../../docs/filecoin/retrieval.md). It runs on the calibration network unless you choose mainnet.

`filecoin` calls [synapse-core](https://github.com/FilOzone/synapse-sdk/tree/master/packages/synapse-core) directly. It uses [clipact](https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md) for the agent output contract, its folder, and its configuration store. The design follows the [CLI guidelines for agents](https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md). The [architecture](../../docs/filecoin/architecture.md) describes the modules and flows.

Install the standalone binary without Node.js on macOS or glibc Linux:

```sh
curl -fsSL https://api.filecoin.io/install | sh
filecoin --help
```

On Windows x64, run the PowerShell installer:

```powershell
powershell -c "irm https://api.filecoin.io/install.ps1 | iex"
filecoin --help
```

Both installers verify SHA-256 checksums against `https://api.filecoin.io/latest.json` and replace the executable atomically. They install into `~/.local/bin/filecoin` on macOS and Linux, or `%USERPROFILE%\.local\bin\filecoin.exe` on Windows. The Windows installer adds that folder to your User `PATH` unless `FILECOIN_NO_MODIFY_PATH=1` is set. Set `FILECOIN_INSTALL_DIR` or `FILECOIN_VERSION` to override the target folder or version. On musl Linux (such as Alpine) or other Windows architectures, use npm.

Releases also publish to npm as [`filecoin`](https://www.npmjs.com/package/filecoin), which needs Node.js 24 or newer. Install it, or run it without installing with `npx -y filecoin`:

```sh
npm install --global filecoin
filecoin --help
```

To build `filecoin` from source, install Bun 1.5.0 and follow the [workspace setup instructions](../../README.md#build-and-check). Run these commands from the repository root.

```sh
bun run turbo run build --filter=filecoin
alias filecoin="node $PWD/packages/filecoin-cli/bin/filecoin.js"
filecoin --help
```

## Log in

```sh
filecoin login
```

`filecoin login` generates a session key and saves it locally. It then opens the [Filecoin Pay console](https://pay.filecoin.cloud/console)'s setup page with the key's address. The wallet owner reviews the request there and approves it with their wallet. The private key never leaves the machine, and the CLI finds the approval on chain, so there is nothing to copy back.

By default, `filecoin login` requests the `createDataSet`, `addPieces`, and `schedulePieceRemovals` scopes for 30 days, under the name `filecoin-cli`. To request other scopes, repeat `--scopes`. `--name` sets the name the owner sees, which is recorded on chain, and `--days` sets the expiry. The owner can change all three on the page before approving.

The session key signs each request, the provider submits the transactions, and the wallet pays for storage.

In a terminal, `filecoin login` opens the browser and waits for approval. An agent, or any run without a terminal, gets a `login_pending` error instead and never waits. The error's `next` steps are the approval link for the user and `filecoin login --check` for the agent to run after the user approves. `--check` only confirms the saved key and never generates a new one.

Running `filecoin login` again never drops permissions from a saved key. Flags you leave out keep the saved key's scopes, name, and expiry. An interrupted login resumes with the same key, and an approved key is reused when every requested scope is live. Passing additional `--scopes`, a different `--name`, or updated `--days` updates the saved key in place on the console setup page, so existing Grants stay valid. Passing only live `--scopes` drops unapproved or expired scopes. `filecoin login` generates a new key on its own only when no key is saved or every scope on chain has expired. To replace a live key with a new one, run `filecoin logout` and then `filecoin login`.

For CI, set `FILECOIN_SESSION_KEY`, or pass `--session-key-file <path>` (`-` for stdin), with `FILECOIN_ROOT_ADDRESS` instead of running `filecoin login`. `filecoin` rejects `--session-key` as a flag and never prints the key.

### Get and manage Grants for encrypted uploads

Encrypted uploads (`put --encrypt`) need a group key Grant from the wallet owner. During initial login, `filecoin login --encrypt` (or `--group <path>`) asks for both the session-key approval and the Grant in one visit to the console:

```sh
filecoin login --encrypt
filecoin login --group photos/2026
```

After the owner approves, the console shows the Grant as one line that starts with `fgr1_`. In a terminal, `filecoin login` asks you to paste it. An agent gets `login_pending` instead, with steps to confirm the key with `filecoin login --check` and then import the Grant with `filecoin grants import`.

On an already-approved session, manage Grants with `filecoin grants`:

```sh
filecoin grants ls                            # inspect saved or supplied Grants offline
filecoin grants request                       # request or reissue a Grant for the whole group key
filecoin grants request --group photos/2026   # request or reissue a Grant for one group
filecoin grants import fgr1_…                 # validate and save one or more Grants offline
filecoin grants import                        # paste a Grant at a terminal prompt
```

- `filecoin grants request` builds a Grant-only console setup link offline (zero chain RPCs) for the saved approved session key and saves the pending request. In a terminal it opens the link and asks you to paste the Grant (`--no-wait` skips prompting). For an agent it returns `grant_pending` with the link and a `filecoin grants import` step.
- `filecoin grants import` validates Grants completely offline against the saved approved session key, its owner, the network, the group key of any live saved Grants, and expiry. It accepts positional arguments, repeated `--grant` flags, or comma-separated Grants (all-or-nothing), and ignores `FILECOIN_GRANT` so a runtime override never skips the paste prompt or writes to `config.json`. A Grant that fails a check returns `grant_refused`. `filecoin` saves the Grant text next to the session key, one per group, and never saves the key it opens.
- `filecoin grants ls` inspects Grants offline (and any pending Grant request on a saved session). `filecoin status` also lists the Grants under `session.encryption`.
- For CI or one-off runs, pass Grants with `--grant` (repeatable or comma-separated) or `FILECOIN_GRANT` on `put`, `get`, `share`, `status`, and `grants ls`.

The default [Filecoin Pay console](https://pay.filecoin.cloud/console) issues format 2 Grants.

### Store an encrypted file or folder

```sh
filecoin put ./notes --encrypt               # writes with the Grant of the whole group key
filecoin put ./notes --group team/notes      # writes under a group, implies --encrypt
filecoin put ./notes --encrypt --dry-run     # upper bound of the size, and the cost; encrypts nothing
```

`put --encrypt` encrypts the file or folder on the machine, in the format filecoin-pin writes, then stores the encrypted file, `encrypted.fee`, like any other put. The content, the file and folder names, and the plaintext root CID stay private. The owner, the group key, the group, and the rough size are public, and anyone can fetch the ciphertext. `filecoin get <ref>` downloads and decrypts it with the session's Grants.

- The session needs a Grant that covers the group. A Grant for the whole group key covers every group, and a group's Grant covers the groups beneath it. Without `--group`, `put` writes with the Grant of the whole group key, or under the one group the session's Grants cover. When no Grant applies, `put` fails at once with `grant_required` and a step for the user to run `filecoin grants request`, or `filecoin grants request --group <path>`. With `FILECOIN_SESSION_KEY`, the step is to pass a Grant with `--grant` or `FILECOIN_GRANT` instead. It never starts a login or Grant request itself.
- `--name` sets the public piece name, which is `encrypted.fee` by default. The real name stays inside the ciphertext.
- An encrypted upload holds at most 68,182,605,824 bytes (63.5 GiB), encryption and outer CAR overhead included (about 16 MiB at the limit). `put` checks funds and free disk space before encrypting, then writes `staging/<op_id>/encrypted.fee` in the state folder until the upload finishes. The next encrypted put removes orphaned staging folders left by hard crashes, and `filecoin operations resume` uploads a saved operation's staged file again so the PieceCID doesn't change.
- The folder rules are the same as for a plain put, `--include-hidden` included. An error counts the entries that can't be stored by kind, such as `2 symlinks`, and never names them. Run `filecoin put <folder> --dry-run` without encryption to list them.
- The result has no `urls.browser` and no `resource.url`, because a browser would show only ciphertext. `urls.piece` returns the stored bytes, and `resource.encrypted` is `true`.

### Share an encrypted upload

```sh
filecoin share res_…                                   # open #v1/ share link
filecoin share res_… --restricted                      # returns url and accessKey separately
filecoin share res_… --viewer-url https://viewer.filecoin.cloud/
filecoin get "https://filecoin.page/#v1/…"     # decrypts without a session key
FILECOIN_ACCESS_KEY=fak1_… filecoin get "https://filecoin.page/#v1/…"
```

`filecoin share <target>` creates a `#v1/` share link for an encrypted upload named by ref, PieceCID, or encrypted root CID. Anyone with an open share link (or a restricted link and its `fak1_…` Access key) can decrypt the upload, and a share link cannot be revoked.

- `share` verifies the outer CAR prefix and authenticates FEE chunk 0 with the session's Grants before minting the link, so it reads only the leading blocks rather than the full upload. If Curio has not indexed `/ipfs/<rootCid>` yet for a managed ref, `share` falls back to `/public/<pieceCid>`. For a bare PieceCID, `share` verifies the full piece against the PieceCID first.
- `--restricted` omits the Access key from the URL fragment and returns `accessKey` separately, so you can send the link and key over different channels.
- `--viewer-url`, or `FILECOIN_VIEWER_URL`, overrides the default viewer URL (`https://filecoin.page/`). Only `https:` URLs (and `http:` on loopback hosts) are accepted.
- `filecoin get <share-url>` decrypts a `#v1/` share link locally without a session key or Grant, fetching the ciphertext by its root CID through `FILECOIN_API_URL`. For a restricted link, pass the Access key through `FILECOIN_ACCESS_KEY` or `--access-key-file <path>` (`-` for stdin). `filecoin` rejects `--access-key` as a flag and redacts the key in `--debug`.

## Check the account

The session key cannot fund the account. `filecoin status` reports the expiry of each scope, any group key Grants, and the Warm Storage (FWSS) approval. It also reports these balances and totals:

- `wallet`: the FIL and USDFC in the wallet. FIL pays gas, and USDFC in the wallet is not yet deposited.
- `account`: the Filecoin Pay funds, available funds, and debt. `locked` is split into `rateLockup`, which keeps providers paid for one lockup period after a rail ends and scales with the storage rate, and `fixedLockup`, which is reserved for one-time payments across rails, such as each data set's lifecycle reserve for create, add, and remove fees. The names match synapse-core's `totalRateBasedLockup` and `totalFixedLockup`. `burnRatePerMonth` is the USDFC spent every 30 days at the current rate.
- `account.health`: `deficit` when the account owes debt or its available funds are spent, `warning` with 14 days or less left, and `healthy` otherwise. `runwayDays` and `fundedUntil` say when the available funds run out. Both are absent when nothing is being spent.
- `storage`: the number of live data sets and the bytes they store, as Warm Storage prices them.

When the account needs a deposit or the Warm Storage approval, `filecoin status` also returns a funding link to the console's setup page, which asks for both. `account.consoleUrl` always links the console home, where the owner manages funds, services, and approvals. filecoin-pin's `dashboard` command opens the same page.

`filecoin doctor` shows the network, RPC, Filecoin Pay console origin (`console`), filecoin-api origin (`api`), and folder that `filecoin` resolved, with the source of each value. It also checks the database and the RPC.

## Store and retrieve

```sh
filecoin put ./report.pdf          # UnixFS CAR  → <api>/get/<rootCid>?browser=true
filecoin put ./report.pdf --raw    # raw piece   → <api>/get/<pieceCid>?browser=true
filecoin put ./site                # UnixFS CAR  → <api>/get/<rootCid>?browser=true
filecoin put ./site --include-hidden # also stores dot-named files and folders
filecoin put ./site --dry-run      # size, provider, cost, and authorization; stores nothing
filecoin get res_… --output ./copy # extracts a CAR from /ipfs, checking each block
filecoin ls                        # add --all to include removed pieces
filecoin inspect res_… --check     # sends a HEAD request to the piece URL
filecoin inspect 39723/0           # a piece from ls, or a PieceCID or root CID
filecoin delete res_… --yes        # schedules removal of every copy
filecoin delete 39723/0 --dry-run  # lists the copies a target names; signs nothing
```

`filecoin` packs a file or a folder into a UnixFS CAR with the IPIP-499 `unixfs-v1-2025` profile, the same way as [Filecoin Pin](https://github.com/filecoin-project/filecoin-pin). The CAR goes into a data set with `withIPFSIndexing`, so Curio serves it at `/ipfs/<rootCid>`. `put` and `ls` print the root CID. A file's root CID is the file's own, with no directory around it. Curio's `/ipfs` endpoint is a trustless gateway. It returns blocks and CARs, not rendered pages.

`put --raw` stores a file as its exact bytes, with no root CID and no IPFS indexing. Use it when a download from `/public/<pieceCid>` must be the file itself.

Each data set pays a flat fee every month while it holds pieces, 0.12 USDFC on Calibration, on top of its storage rate. A new data set also locks a 0.5 USDFC reserve until you terminate it, which needs the `terminateService` scope that `login` doesn't grant. `--raw` files and encrypted uploads go into their own data sets, so the first such put on a provider creates a data set there. A put into an existing data set that holds pieces adds only the storage rate of its bytes. A put into an emptied data set adds the flat fee again.

`put --dry-run` shows what a put costs before you store anything:

- `cost.rateIncreasePerMonth` is what the put adds to the burn rate that `filecoin status` reports.
- `cost.ratePerMonth` is the rate of the data sets the put touches, after the put. It is not what the put adds.
- `cost.newDataSets` counts the data sets the put creates, and `cost.copies` prices each copy. A copy's `reserveLockup` is the part of its lockup that stays locked until the data set is terminated.
- `cost.burnRatePerMonthAfter`, `cost.availableFundsAfter`, and `cost.runwayDaysAfter` show the account after the put.

`put` and its dry run list in `warnings` each data set the put creates and a missing second copy. `put` also prints them on stderr as `filecoin: warning:` lines. Neither asks before it creates a data set.

`put` refuses a path that is itself a symlink, with or without `--raw`, and fails with `invalid_input`. Pass the path the link points to. A symlink in a parent directory of the path is fine.

`put` returns two links on filecoin-api's `/get/{cid}` route, which redirects without proxying the bytes:

- `urls.piece` redirects to the exact stored bytes at a provider's `/public/<pieceCid>`: the CAR, or the file stored with `--raw`.
- `urls.browser` is the link to share. A CAR goes through [filecoin.page](https://filecoin.page), which verifies the blocks in the browser. A browser renders a raw file from the same `/public` URL.

`put` also prints an early browser link to stderr as `filecoin: link: <url>`, so an agent can show it to the user while the commit confirms:

- **A file's link** comes once the provider has parked the piece. It carries a `provider=<id>` hint, and filecoin-api redirects to that provider until its indexer has the piece. Curio serves a parked piece before the commit, so the link works at once.
- **A folder's link** comes once the commit is sent. It goes to filecoin.page, which finds the blocks through IPNI. Curio indexes the CAR and announces it to IPNI when it receives the commit, so the link starts working shortly after.

The links in the result carry no hint. filecoin-api finds providers through its indexer, so they return 404 until the indexer has the piece. `filecoin get` downloads from the provider directly.

`put` stores two copies, as synapse-sdk does. After the first copy confirms, a second provider pulls the piece from the first, so the machine uploads it once. If no second provider can store it, the put still succeeds with one copy. The result's `requestedCopies` is 2, `resource.copies` has one entry, and `copyFailures` lists each provider that failed and why. `--dry-run` names the second provider in `secondaryProvider` and prices both copies.

`filecoin get <target>` checks what it downloads, and the target decides what it returns:

- A ref of a file or folder stored as a CAR, or its root CID, returns the extracted file or folder. `get` streams the root from the provider's `/ipfs/<rootCid>` as a depth-first CAR and checks each block against its CID while it writes, so no CAR goes to disk. Curio serves `/ipfs` a few minutes after the commit. Before that, `get` fails with a retryable `not_found`.
- A PieceCID returns the exact stored bytes from `/public/<pieceCid>`, checked against the PieceCID. For a file or folder stored as a CAR, that is the CAR, saved as `<name>.car` by default. A PieceCID of an encrypted upload returns the decrypted file or folder instead.
- A ref of a file stored with `--raw` returns the file from `/public`, checked against the PieceCID.
- An encrypted ref, or a root CID whose file is an encrypted upload, returns the decrypted file or folder. `get` decrypts while it downloads from `/ipfs`, with a Grant the session holds, and checks the chunk tags and the inner blocks too. Without `--output`, it writes `./<original name>`, with modes that make it readable only by you on macOS and Linux (files 0600, folders 0700). Nothing reaches the output until the download and every check pass. Without a Grant that opens the upload, `get` fails with `grant_required` or `decrypt_failed`. A PieceCID downloads once to a temporary directory, checks every byte against the PieceCID, and decrypts from disk, so it opens an upload before Curio has indexed `/ipfs` or when another tool stored its blocks out of order. `--no-decrypt` keeps the ciphertext and needs no Grant: `encrypted.fee` for a ref or root CID, and the stored CAR for a PieceCID.
- A `#v1/` share link decrypts the upload without a session key or Grant, reading `FILECOIN_ACCESS_KEY` or `--access-key-file <path>` (`-` for stdin) for a restricted link. Without `--output`, it writes `./<rootCid>` (matching a plain bare root CID, unlike a Grant-opened upload) instead of a sender-chosen name, and refuses `--no-decrypt`.

A ref, or a CID in local state, downloads from the provider of the first saved copy. Any other CID resolves through filecoin-api's `/get/{cid}` and needs no login.

Packing skips dot-named files and folders unless you pass `--include-hidden`. A hidden folder that you pass as the path gets no exception: packing still skips the dot-named entries inside it. A dot-named file that you pass as the path is stored either way.

`--include-hidden` stores files such as `.env`, `.git`, and `.DS_Store`. Everything you `put` is public, so check the folder for secrets first. `put --dry-run --include-hidden` reports the file count and size with those entries.

A folder that holds a symlink, a FIFO, a socket, a device, or a name with a backslash fails with `invalid_input`. The error's `message` names the first such entry, and `details` names each one. A folder's own name or a single file's name may have a backslash. The packed CAR, or a file stored with `--raw`, must be between 1 and 68,182,605,824 bytes (63.5 GiB).

`filecoin delete <target>` schedules removal of stored copies, and the providers then delete them. The target is a ref, a PieceCID, a root CID, or the `<dataSetId>/<pieceId>` that `ls` prints:

- A ref removes every copy of the resource. Its state becomes `removal_pending`.
- A PieceCID or root CID removes every copy that the wallet pays for, including copies stored from another machine or by another tool, such as filecoin-pin. Each copy's `source` names the tool that created its data set.
- `<dataSetId>/<pieceId>` removes that one copy.

`--provider <id>` keeps only the copies on one provider. `delete` finds the copies of a CID or pair through filecoin-api, then checks each one on chain before it signs. It skips copies that are already scheduled for removal or removed. `--dry-run` lists the copies and their state without signing. Without `--yes`, `delete` asks a human at a terminal to confirm. In every other case, including for agents, it returns `confirmation_required` with a `by: "user"` approval step and a `by: "agent"` step to rerun with `--yes`.

## List the wallet's data sets

```sh
filecoin datasets ls                 # add --all to include data sets deleted on chain
filecoin datasets ls --provider 9    # only data sets with storage provider 9
filecoin datasets inspect 39723      # the data set, its provider, and a page of its pieces
```

`filecoin ls` and `filecoin datasets` read filecoin-api, so they show every piece and data set the wallet pays for, whichever machine or tool stored it. `ls` lists the pieces across all data sets, with the `name` and `rootCid` that `put` saves in the piece metadata, and `--provider <id>` keeps one provider's. `ls` and `datasets inspect` give each piece the `resourceRef` of the managed resource stored as that piece, when this machine has one. A resource stored as two copies is two pieces. Without a ref, download a piece with `filecoin get <rootCid>` or `filecoin get <pieceCid>`, and inspect it with `filecoin inspect <dataSetId>/<pieceId>`, its PieceCID, or its root CID. `inspect` shows the managed resource when this machine has one, and the wallet's pieces filecoin-api has for the target, removed ones included. A new put has no pieces for a few minutes, until the indexer adds them. Add `--removed` to `datasets inspect` to include removed pieces.

filecoin-api learns about new data sets and pieces from its indexer, so one added in the last few minutes can be missing. When filecoin-api limits the request rate, the result is a retryable `rate_limited` error. When it fails or can't be reached, the result is a retryable `service_unavailable`.

## Resume an interrupted put or delete

```sh
filecoin operations ls --incomplete
filecoin operations inspect op_…
filecoin operations resume op_…
```

Each `put` and `delete` saves an operation in the local SQLite database before it changes anything on chain or at the provider. It prints the operation ID to stderr at once, so the ID survives even a SIGKILL. It then saves a checkpoint after each step.

An error from a put or delete carries a `filecoin operations resume <id>` step and is never `retryable`. Running the original command again would start a new paid operation. Errors with a `filecoin` code also carry the ID in `error.details.operationId`. clipact's built-in codes, such as `invalid_input`, keep their own `details`.

A resumed put never commits twice. `filecoin` signs the commit with a fresh nonce and saves it before sending it. A resume first asks FWSS (`clientNonces`) whether that nonce landed. If it did not, the resume sends the same signature again, and FWSS accepts it at most once.

A resume also does the following:

- Skips the upload when the provider already has the piece.
- Fails with `source_changed` when the source file changed.
- Fails with `invalid_input` when it still has to upload and the source path is now a symlink. Replace the link with the file or folder itself, then resume.
- Returns the saved result of an operation that already completed.

If a removal transaction reverts, the resource stays active and you can resume the delete.

Ctrl+C, SIGTERM, or SIGHUP stops the work at the next step. `filecoin` returns an `interrupted` result with the resume step, then re-raises the signal, so the shell sees `130`, `143`, or `129`.

## Output and errors

`filecoin` follows the [clipact](https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md) output contract. It uses machine mode when you pass `--json`, set `FILECOIN_OUTPUT=json`, run it from a detected agent, or redirect stdout away from a terminal. In machine mode, it writes one JSON object to stdout, with `data` on success or `error` on failure, then optional `next` steps. The exit code is `0` when the result has `data` and `1` when it has `error`. Diagnostics and progress go to stderr in every mode.

On-chain IDs and amounts are decimal strings, chain IDs and byte sizes are numbers, and addresses are lowercase. Field names match [filecoin-api](../../apps/filecoin-api/README.md): `pieceCid`, `rootCid`, `size`, `payer`, `rootAddress` for the wallet, `sessionAddress` for the session key, and `serviceUrl` for a provider endpoint. The CLI leaves out a field it has no value for.

| Command                       | Prints                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filecoin schema --list`      | Every command, offline                                                                                                                                  |
| `filecoin schema <command>`   | The command's input and output as JSON Schema, and its error codes                                                                                      |
| `filecoin completion <shell>` | A completion script for `bash`, `zsh`, or `fish`                                                                                                        |
| `filecoin skills install`     | Installs the bundled [agent skills](../../plugins/filecoin/skills), which the build copies from the [filecoin plugin](../../plugins/filecoin/README.md) |
| `filecoin upgrade`            | Upgrades an installed `filecoin` copy and refreshes stale managed global skills                                                                         |

| Error code                                                                                                                                                                                | Meaning                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth_required`, `login_pending`, `session_expired`, `permission_denied`                                                                                                                  | The agent runs `filecoin login` (or `filecoin login --check` after approval), and the user approves the key at the console link                                                                       |
| `grant_pending`                                                                                                                                                                           | The session key is approved and waits for a Grant from the console. The user issues and copies the Grant at the link, and the agent runs `filecoin grants import`                                     |
| `session_conflict`                                                                                                                                                                        | The saved key changed while a command ran, or `filecoin login` was asked for a new Grant on an approved key. Follow the `next` steps                                                                  |
| `grant_refused`                                                                                                                                                                           | A Grant failed a check, named in `details.reason`. Copy it again for `filecoin grants import`, or ask for a new one with `filecoin grants request`                                                    |
| `grant_required`                                                                                                                                                                          | `put --encrypt`, `get`, or `share` has no Grant for the group, as `details.reason` says. The user runs `filecoin grants request`, passes `--grant` or `FILECOIN_GRANT`, or the agent passes `--group` |
| `decrypt_failed`                                                                                                                                                                          | `get` or `share` can't open the upload or share link: another owner, a wrong or missing Access key, an expired link, or damaged content, as `details.reason` says. Nothing was written                |
| `insufficient_funds`                                                                                                                                                                      | The user must fund the account or approve Warm Storage at the console link                                                                                                                            |
| `not_found`                                                                                                                                                                               | No resource, operation, provider, or piece has that name                                                                                                                                              |
| `output_exists`                                                                                                                                                                           | The `filecoin get` output path exists. Choose another path with `--output`, or delete or move the existing path                                                                                       |
| `operation_failed`, `commit_rejected`, `removal_reverted`, `source_changed`, `staging_missing`, `operation_running`                                                                       | A put or delete stopped. Follow the `next` steps                                                                                                                                                      |
| `verification_failed`                                                                                                                                                                     | Retrieved bytes or blocks do not match their CIDs, or a retrieved CAR is malformed or over a size limit                                                                                               |
| `unsafe_path`                                                                                                                                                                             | A retrieved archive tried to write outside the output directory                                                                                                                                       |
| `invalid_input`, `confirmation_required`, `interrupted`, `internal_error`, `rate_limited`, `service_unavailable`, `timeout`, `upgrade_unsupported`, `upgrade_failed`, `checksum_mismatch` | Built into clipact. See [clipact errors](https://github.com/hugomrdias/agents/blob/main/packages/clipact/README.md#errors)                                                                            |

## Configuration and state

| Variable                                            | Purpose                                                                                                                                                                                                                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FILECOIN_NETWORK`                                  | `mainnet` or `calibration`. `--network` takes precedence, then `FILECOIN_NETWORK`, then the config file, then `calibration`                                                                                                                                           |
| `FILECOIN_SESSION_KEY`, `FILECOIN_ROOT_ADDRESS`     | Session key (also `--session-key-file <path>`, or `-` for stdin) and wallet address, used instead of `filecoin login`                                                                                                                                                 |
| `FILECOIN_GRANT`                                    | One or comma-separated group key Grants (`fgr1_…`) for the session key, fallback for `--grant` on `put`, `get`, `share`, `status`, and `grants ls`, replacing Grants saved in `config.json`                                                                           |
| `FILECOIN_ACCESS_KEY`                               | Access key (`fak1_…`) for opening a restricted `#v1/` share link with `filecoin get` (also `--access-key-file <path>`, or `-` for stdin). Redacted in `--debug`                                                                                                       |
| `FILECOIN_VIEWER_URL`                               | Share link viewer URL for `filecoin share`, overridden by `--viewer-url`. Default: `https://filecoin.page/`                                                                                                                                                           |
| `FILECOIN_CONFIG_DIR`                               | Absolute path of the folder that holds `config.json` and `state.db`. Default: `~/Library/Application Support/filecoin` on macOS, `%LOCALAPPDATA%\filecoin` on Windows, and `$XDG_DATA_HOME/filecoin` (`~/.local/share/filecoin`) elsewhere                            |
| `FILECOIN_RPC_URL`                                  | RPC endpoint. Default: synapse-core's fallback transport for the chain                                                                                                                                                                                                |
| `FILECOIN_CONSOLE_URL`                              | Filecoin Pay console origin for approval, funding, and revoke links, such as `https://filecoin-pay-explorer-staging.vercel.app` for staging. Default: `https://pay.filecoin.cloud`                                                                                    |
| `FILECOIN_API_URL`                                  | filecoin-api origin for retrieval links and `datasets` reads, such as `http://localhost:8787` for a local API. Default: `https://api.filecoin.io`                                                                                                                     |
| `DO_NOT_TRACK`, `FILECOIN_TELEMETRY`                | `DO_NOT_TRACK=1` or `FILECOIN_TELEMETRY=0` drops the `utm_*` tags from console links, as clipact's telemetry opt-outs. The tags tell the console's analytics that the visit came from the `filecoin` CLI, which flow printed the link, and which agent ran it, if any |
| `FILECOIN_OUTPUT`, `FILECOIN_AGENT`                 | Override clipact's output mode and agent detection                                                                                                                                                                                                                    |
| `NO_UPDATE_NOTIFIER`, `FILECOIN_NO_UPDATE_NOTIFIER` | Disable background update checks and interactive update notices                                                                                                                                                                                                       |

`FILECOIN_RPC_URL`, `FILECOIN_CONSOLE_URL`, `FILECOIN_API_URL`, and `FILECOIN_CONFIG_DIR` apply to every command and have no flags. `filecoin --help` lists them under Environment, `filecoin schema --list` publishes the three URLs under `globals`, and `filecoin doctor` shows each value and its source. An invalid URL, or a relative `FILECOIN_CONFIG_DIR`, fails with `invalid_input` that names the variable. clipact creates the folder with mode 0700 the first time a command needs it.

The prototype saves the session private key in `config.json` with mode 0600, so only its owner can read it. `filecoin logout` deletes the local key. The key stays authorized on chain until its scopes expire or the owner revokes it, so `logout` returns the console's revoke link as `data.revokeUrl` and as a `by: "user"` step. A pending key gets the link too, because the owner may have approved it after `login` last checked. `config.json` keeps that key's address, without its private key, so a second `logout` repeats the link. The next `login` drops it.

## Development

Each command has a definition in `src/commands/` and a handler in `src/handlers/`. The `put` definition uses viem's unit helpers to format USDFC amounts. clipact loads a handler only when its command runs, so `--help`, `--version`, and `schema` never import synapse-core.

`bun run build` uses Bun to bundle the CLI into `dist/` for Node.js. The build checks that handlers and synapse-core stay out of the startup chunks. `bin/filecoin.js` turns on Node's compile cache, then loads the bundle.

The CI and release workflows use Bun 1.5.0 to compile the standalone CLI ahead of time. To select a local Bun binary, set `BUN` to its path.

`bun run turbo run compile --filter=filecoin` compiles `src/main.ts` into a standalone executable under `dist-bin/` with `skills/` embedded from the plugin. `dist-bin/` is gitignored and left out of npm's `files`, so npm still ships only the JS bundle. `scripts/release-manifest.ts` hashes compiled release binaries into `checksums.txt` and `latest.json` for `.github/workflows/release.yml`.

Most tests run the CLI in process with `clipact/testing`. `test/contract.test.ts` spawns the built `bin/filecoin.js` to test stdout, exit codes, and signals on a real process. `bun run --filter filecoin smoke` runs smoke tests against the compiled executable in `dist-bin/`. Update notices and `filecoin upgrade` read `https://api.filecoin.io/latest.json` for both standalone and npm installs so updates wait until every release channel is ready.
