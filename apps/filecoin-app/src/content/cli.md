# CLI

`filecoin` stores a file or a folder as two copies on two storage providers and returns retrieval links. It runs on the calibration network unless you choose mainnet. It needs Node.js 24 or newer. Install the [`filecoin` package from npm](https://www.npmjs.com/package/filecoin):

```sh
npm install -g filecoin
```

Or run it without installing, as `npx -y filecoin`.

This page explains how `filecoin` works. The CLI describes its own commands, which always match the installed version:

- `filecoin --help` lists the commands, and `filecoin <command> --help` shows examples and flags.
- `filecoin schema <command>` prints the command's input and output as JSON Schema, and what each error code means. `filecoin schema --list` lists every command with its side effects.

## Log in

```sh
filecoin login
```

`filecoin login` makes a session key and saves it on your machine. It then opens the [Filecoin Pay console](https://pay.filecoin.cloud/console)'s setup page with the key's address. The wallet owner reviews the request there and approves it with their wallet. The CLI finds the approval on chain, so there is nothing to copy back.

By default, `filecoin login` asks for the `createDataSet`, `addPieces`, and `schedulePieceRemovals` permissions for 30 days, under the name `filecoin-cli`. Repeat `--scopes` to ask for others. `--name` sets the name the owner sees, which is recorded on chain, and `--days` sets the expiry. The owner can change all three on the page before they approve the key.

The session key signs each request, the provider submits the transactions, and the wallet pays for storage. The key cannot withdraw or transfer funds, but it can spend your Filecoin Pay deposit on storage fees and [lockups](#lockup) until it expires or you revoke it.

In a terminal, `filecoin login` opens the browser and waits for approval. An agent, or any run without a terminal, gets a `login_pending` error instead and never waits. The error's `next` steps are the approval link for the user and `filecoin login --check` for the agent to run after the user approves. `--check` only confirms the saved key and never makes a new one.

Running `filecoin login` again never drops permissions from a saved key. Flags you leave out keep the key's scopes, name, and expiry. An interrupted login resumes with the same key. `filecoin login` reuses an approved key when every requested permission is live. Passing additional `--scopes`, a different `--name`, or updated `--days` updates the saved key in place. Passing only live `--scopes` drops unapproved permissions. `filecoin login` generates a new key on its own only when no key is saved or every permission on chain has expired. To replace a live key with a new one, run `filecoin logout` and then `filecoin login`.

For CI or a [cloud agent](/agents#cloud-agents), set `FILECOIN_SESSION_KEY`, or pass `--session-key-file <path>` (`-` for stdin), with `FILECOIN_ROOT_ADDRESS` instead of running `filecoin login`.

## Check the account

The session key cannot fund the account. `filecoin status` reports:

- when each permission expires, and the Warm Storage approval
- the FIL and USDFC in the wallet
- the Filecoin Pay funds, and how they are locked
- the monthly spend, and how many days the funds last
- the bytes stored

When the account needs a deposit or the Warm Storage approval, `filecoin status` also returns a funding link. The link opens the console's setup page, which asks for both. The output always includes a link to the console home, where you manage funds, services, and approvals.

`filecoin doctor` shows the CLI version, install method, cached update status, network, RPC, Filecoin Pay console and filecoin-api origins, config file, data folder, and credentials state, with where each setting came from. It also checks the state database and the RPC endpoint.

### Lockup

Each data set has a Filecoin Pay rail that locks part of your deposit. That lockup keeps providers paid for one lockup period if your balance runs out or a rail ends. Locked USDFC cannot pay for new uploads until it unlocks. `filecoin status` reports the total as `account.locked`, split into two parts:

- **Rate lockup (`rateLockup`).** 30 days of each data set's monthly rate, which combines the per-TiB storage rate and a flat monthly fee while the data set holds pieces. Removing pieces lowers this lockup.
- **Fixed lockup (`fixedLockup`).** Funds reserved for one-time payments across your rails. For each new data set, Warm Storage locks a lifecycle reserve to cover one-time fees for creating the data set, adding pieces, and scheduling removals. Warm Storage tops it up when later operations draw it down. The reserve stays locked until the owner terminates the data set.

`filecoin put` stores two copies on two providers, so the first upload creates two data sets and locks both parts twice. Prices come from the chain's price list and can change. On Calibration as of 2026-12-09, each new data set pays a flat 0.12 USDFC per month and locks a 0.5 USDFC reserve. With 30 days of that monthly fee locked as well, a small first two-copy upload locks about 1.24 USDFC. Later uploads into the same data sets add only the 30-day rate lockup for their size, plus any reserve top-up. The first `--raw` upload, and the first encrypted upload under each group key, creates its own data sets and locks the same amounts again.

Run `filecoin put <path> --dry-run` before you store to price both copies and see `cost.lockup` and `cost.depositNeeded`, which includes runway and a buffer. When `cost.ready` is `false`, open `cost.fundingUrl` to deposit the full amount before the upload starts.

## Store and retrieve

```sh
filecoin put ./report.pdf          # a file, packed into a UnixFS CAR with an IPFS root CID
filecoin put ./report.pdf --raw    # a file, stored as its exact bytes
filecoin put ./site                # a folder, packed into a UnixFS CAR
filecoin put ./site --include-hidden # a folder with its dot-named files and folders
filecoin put ./site --dry-run      # size, provider, cost, and authorization; stores nothing
filecoin get res_… --output ./copy # extracts a CAR, checking each block
filecoin ls                        # every piece the wallet pays for; add --all to include removed ones
filecoin inspect res_… --check     # checks that the piece link answers
filecoin inspect 39723/0           # a piece from ls, or a PieceCID or root CID
filecoin delete res_… --yes        # schedules removal of every copy
filecoin delete 39723/0 --dry-run  # lists the copies a target names; signs nothing
```

`put` returns `urls.browser`, the link to share, and `urls.piece`, the exact stored bytes. [Retrieve and verify](/docs/retrieve) explains what each link and `filecoin get` check.

Packing skips dot-named files and folders inside a folder. It rejects symlinks, FIFOs, sockets, devices, and names containing `\`. `--include-hidden` stores all the dot-named entries, such as `.env`, `.git`, and `.DS_Store`, which become public. Pass it to `put --dry-run` too, so the estimate counts and sizes the same files as the upload. The packed file or folder, or a file stored with `--raw`, must be between 127 bytes and 68,182,605,824 bytes (63.5 GiB).

Each new data set adds a monthly fee and a [lockup](#lockup). `--raw` files and encrypted uploads go into their own data sets, so the first such put on a provider creates one. `put --dry-run` reports `cost.rateIncreasePerMonth`, `cost.lockup`, `cost.depositNeeded`, and the burn rate, available funds, and runway after the put. `cost.ratePerMonth` is the rate of the touched data sets, not what the put adds. `put` and its dry run list each new data set and a missing second copy in `warnings`, and `put` also prints them on stderr.

`delete` takes a ref, a PieceCID, a root CID, or a `<dataSetId>/<pieceId>` from `ls`, and schedules removal of the copies it names. The providers then delete them. A ref or a CID removes every copy that the wallet pays for, including copies stored from another machine or by another tool. A `<dataSetId>/<pieceId>` removes one copy. With `--provider <id>`, `delete` removes only the copies on that provider. `--dry-run` lists the copies without signing. Without `--yes`, `delete` asks a person at a terminal to confirm. Everyone else, including agents, gets `confirmation_required` with a `by: "user"` approval step and a `by: "agent"` step to rerun with `--yes`.

## Resume an interrupted put or delete

```sh
filecoin operations ls --incomplete
filecoin operations inspect op_…
filecoin operations resume op_…
```

Each `put` and `delete` saves an operation before it changes anything, and prints its ID to stderr at once. An error from a put or a delete carries a `filecoin operations resume <id>` step. Run that step instead of the original command, which would start a new paid operation.

A resumed put never stores or pays twice:

- It skips the upload when the provider already has the piece.
- It checks on chain whether the commit landed before it sends it again.
- It fails with `source_changed` when the source file changed.
- It returns the saved result of an operation that already completed.

Ctrl+C stops the work at the next step and returns an `interrupted` result with the resume step.

## Output and errors

When an agent runs `filecoin`, or when you pass `--json` or redirect stdout, `filecoin` writes one JSON object to stdout: `data` on success or `error` on failure, then optional `next` steps. The exit code is `0` with `data` and `1` with `error`. Progress goes to stderr.

Each error has a stable `code`, and `filecoin schema <command>` lists the codes the command returns and what they mean. Errors that need a person, such as `login_pending` and `insufficient_funds`, carry a `next` step with a Filecoin Pay console link for the user.

## Configuration

| Variable                                            | Purpose                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FILECOIN_NETWORK`                                  | `mainnet` or `calibration`. `--network` overrides `FILECOIN_NETWORK`, which overrides the config file. The default is `calibration`                                                                                                                                                |
| `FILECOIN_SESSION_KEY`, `FILECOIN_ROOT_ADDRESS`     | Session key and wallet address, used instead of `filecoin login`                                                                                                                                                                                                                   |
| `FILECOIN_CONFIG_DIR`                               | Absolute path of the folder that holds `config.json` and `state.db`. Default: `~/Library/Application Support/filecoin` on macOS, `%LOCALAPPDATA%\filecoin` on Windows, and `$XDG_DATA_HOME/filecoin` elsewhere, which is `~/.local/share/filecoin` when `XDG_DATA_HOME` is not set |
| `FILECOIN_RPC_URL`                                  | RPC endpoint                                                                                                                                                                                                                                                                       |
| `FILECOIN_CONSOLE_URL`                              | Filecoin Pay console origin for approval, funding, and revoke links. Default: `https://pay.filecoin.cloud`                                                                                                                                                                         |
| `FILECOIN_API_URL`                                  | filecoin-api origin for retrieval links and piece and data-set reads. Default: `https://api.filecoin.io`                                                                                                                                                                           |
| `DO_NOT_TRACK`, `FILECOIN_TELEMETRY`                | `DO_NOT_TRACK=1` or `FILECOIN_TELEMETRY=0` drops the `utm_*` tags from console links, as clipact's telemetry opt-outs. The tags tell the console's analytics that the visit came from the `filecoin` CLI, which flow printed the link, and which agent ran it, if any              |
| `FILECOIN_OUTPUT`, `FILECOIN_AGENT`                 | Override the output mode and agent detection                                                                                                                                                                                                                                       |
| `NO_UPDATE_NOTIFIER`, `FILECOIN_NO_UPDATE_NOTIFIER` | Disable background update checks and interactive update notices                                                                                                                                                                                                                    |

The prototype saves the session key in `config.json` in that folder, readable only by its owner. `filecoin logout` deletes the local key. The key stays authorized on chain until it expires or you revoke it on the console's [session keys page](https://pay.filecoin.cloud/console/session-keys). `filecoin logout` returns a link that opens the revocation for an approved key.
