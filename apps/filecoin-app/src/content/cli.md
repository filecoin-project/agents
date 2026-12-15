# CLI

`filecoin` stores a file or a folder as two copies on two storage providers and returns retrieval links. It runs on the calibration network unless you choose mainnet.

This page explains how `filecoin` works. The CLI describes its own commands, which always match the installed version:

- `filecoin --help` lists the commands, and `filecoin <command> --help` shows examples and flags.
- `filecoin schema <command>` prints the command's input and output as JSON Schema, and what each error code means. `filecoin schema --list` lists every command with its side effects.

## Install

Install the standalone binary without Node.js, or fall back to npm or `npx -y filecoin`.

<!-- tabs -->

### macOS and Linux

```sh
curl -fsSL https://api.filecoin.io/install | sh
```

The installer writes `~/.local/bin/filecoin`. Set `FILECOIN_INSTALL_DIR` or `FILECOIN_VERSION` to override the target folder or version. On musl Linux, such as Alpine, use npm.

### Windows

```powershell
powershell -c "irm https://api.filecoin.io/install.ps1 | iex"
```

The installer writes `%USERPROFILE%\.local\bin\filecoin.exe` and adds its folder to your User `PATH`. Set `FILECOIN_INSTALL_DIR`, `FILECOIN_VERSION`, or `FILECOIN_NO_MODIFY_PATH=1` to override. On non-x64 Windows, use npm.

### npm

```sh
npm install -g filecoin
```

This command installs the [`filecoin` package from npm](https://www.npmjs.com/package/filecoin). It needs Node.js 24 or newer.

### npx

```sh
npx -y filecoin --help
```

Use `npx -y filecoin` to run the CLI without installing it. It needs Node.js 24 or newer.

<!-- /tabs -->

## Upgrade

```sh
filecoin upgrade
```

`filecoin upgrade` updates an installed copy of `filecoin` and refreshes any stale global agent skills that the CLI installed. Pass `--dry-run` to check for a newer release without changing the installed binary. On Windows, `filecoin upgrade` cannot replace a running standalone executable in place, so re-run `powershell -c "irm https://api.filecoin.io/install.ps1 | iex"` instead.

Interactive sessions check for updates once a day in the background and print a notice when a newer release is available. Set `NO_UPDATE_NOTIFIER=1` or `FILECOIN_NO_UPDATE_NOTIFIER=1` to disable update checks and notices.

## Uninstall

Before you remove `filecoin`, log out to get a revocation link and remove any skills the CLI installed:

```sh
filecoin logout
filecoin skills uninstall --scope global
```

`filecoin logout` deletes the local key and returns a link to revoke it on chain. Deleting local files alone leaves an approved key valid on chain until it expires or you revoke it.

Then remove the binary or package:

<!-- tabs -->

### macOS and Linux

```sh
rm -f ~/.local/bin/filecoin
```

If you set `FILECOIN_INSTALL_DIR`, remove `filecoin` from that folder instead.

### Windows

```powershell
Remove-Item "$env:USERPROFILE\.local\bin\filecoin.exe"
```

If you set `FILECOIN_INSTALL_DIR`, remove `filecoin.exe` from that folder instead.

### npm

```sh
npm uninstall -g filecoin
```

<!-- /tabs -->

To remove local configuration and state as well, delete the data folder listed under `FILECOIN_CONFIG_DIR` in [Configuration](#configuration).

## Log in

```sh
filecoin login
```

`filecoin login` creates a local session key and opens the [Filecoin Pay console](https://pay.filecoin.cloud/console) to approve it with your wallet. By default it requests `createDataSet`, `addPieces`, and `schedulePieceRemovals` for 30 days. Use `--scopes`, `--name`, or `--days` to change those defaults.

The key cannot withdraw or transfer funds, but it can spend your Filecoin Pay deposit on storage fees and [lockups](#lockup) until it expires or you revoke it. Re-running `filecoin login` reuses or updates the saved key in place. Run `filecoin logout` first to replace it with a new key.

In non-interactive runs, `filecoin login` returns an approval link instead of waiting. Run `filecoin login --check` after approval. For CI or [cloud agents](/agents#cloud-agents), set `FILECOIN_SESSION_KEY` or pass `--session-key-file`, together with `FILECOIN_ROOT_ADDRESS`.

## Check the account

`filecoin status` shows your session permissions, wallet balances, Filecoin Pay funds, locked amounts, monthly spend, runway, and stored bytes. When the account needs funds or Warm Storage approval, it includes a prefilled funding link.

`filecoin doctor` checks your local state database, RPC connection, resolved settings, and CLI update status.

### Lockup

Each data set locks part of your Filecoin Pay deposit to keep providers paid if your balance runs out. Locked USDFC cannot pay for new uploads until it unlocks:

- **Rate lockup.** 30 days of each data set's monthly rate, combining the storage rate and flat monthly fee. Removing pieces lowers it.
- **Fixed lockup.** A one-time lifecycle reserve per data set that stays locked until you terminate the data set.

`filecoin put` stores two copies on two providers, so the first upload creates two data sets. The first `--raw` upload and the first encrypted upload under each group key also create their own data sets. Run `filecoin put <path> --dry-run` first to see the exact lockup and deposit needed.

## Store and retrieve

```sh
filecoin put ./report.pdf            # store a file as an IPFS archive (CAR)
filecoin put ./report.pdf --raw      # store a file as its exact bytes
filecoin put ./site --dry-run        # preview size, cost, and lockup
filecoin get res_… --output ./copy   # download and verify
filecoin ls                          # list every piece your wallet pays for
filecoin inspect res_… --check       # check that the piece link answers
filecoin delete res_… --yes          # schedule removal of every copy
```

- `filecoin put` stores two copies between 127 bytes and 63.5 GiB and returns links to share. See [Retrieve and verify](/docs/retrieve) for what each link checks.
- Folder uploads skip hidden files and reject symlinks or special files. Pass `--include-hidden` to include dot-named files. Plain uploads are public.
- `filecoin delete` accepts a ref, PieceCID, root CID, or `<dataSetId>/<pieceId>` from `ls`. Use `--provider <id>` to limit deletion to one provider, `--dry-run` to preview, and `--yes` to confirm without a prompt.

## Encrypt and share

Uploads are public by default. Encrypt files and folders before upload with a group key Grant from your wallet owner:

```sh
filecoin login --encrypt                    # log in and request a Grant
filecoin grants request                     # request a Grant on an existing session
filecoin grants import fgr1_…               # save a Grant locally
filecoin put ./notes --encrypt              # store an encrypted file or folder
filecoin put ./notes --group team/notes     # encrypt under a named group
filecoin share res_…                        # create a share link for filecoin.page
filecoin share res_… --restricted           # return the link and Access key separately
filecoin get "https://filecoin.page/#v1/…"  # download and decrypt a share link
```

`filecoin get` decrypts encrypted uploads automatically when your session holds a matching Grant, or keeps the ciphertext with `--no-decrypt`. Share links cannot be revoked. For a `--restricted` link, pass the Access key to `filecoin get` with `FILECOIN_ACCESS_KEY` or `--access-key-file`.

## Resume an interrupted put or delete

```sh
filecoin operations ls --incomplete
filecoin operations resume op_…
```

Each `put` and `delete` saves checkpoints locally so a failed or interrupted command can resume without storing or paying twice. Follow the `filecoin operations resume <id>` step instead of re-running the original command.

## Output and errors

When an agent runs `filecoin`, or when you pass `--json` or redirect stdout, `filecoin` writes one JSON object to stdout with `data` or `error` and optional `next` steps. Progress goes to stderr. Run `filecoin schema <command>` to see its schema and error codes.

## Configuration

| Variable                                            | Purpose                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FILECOIN_NETWORK`                                  | `mainnet` or `calibration`. Default: `calibration`                                                                                                     |
| `FILECOIN_SESSION_KEY`, `FILECOIN_ROOT_ADDRESS`     | Session key and wallet address, used instead of `filecoin login`                                                                                       |
| `FILECOIN_GRANT`                                    | Group key Grants (`fgr1_…`) for encrypted uploads and downloads, replacing saved Grants                                                                |
| `FILECOIN_ACCESS_KEY`                               | Access key (`fak1_…`) for opening a restricted share link with `filecoin get`                                                                          |
| `FILECOIN_VIEWER_URL`                               | Share link viewer URL for `filecoin share`. Default: `https://filecoin.page/`                                                                          |
| `FILECOIN_CONFIG_DIR`                               | Folder for `config.json` and `state.db`. Defaults to `~/Library/Application Support/filecoin`, `%LOCALAPPDATA%\filecoin`, or `$XDG_DATA_HOME/filecoin` |
| `FILECOIN_RPC_URL`                                  | RPC endpoint                                                                                                                                           |
| `FILECOIN_CONSOLE_URL`                              | Filecoin Pay console origin. Default: `https://pay.filecoin.cloud`                                                                                     |
| `FILECOIN_API_URL`                                  | [API](/docs/api) origin. Default: `https://api.filecoin.io`                                                                                            |
| `DO_NOT_TRACK`, `FILECOIN_TELEMETRY`                | Set `DO_NOT_TRACK=1` or `FILECOIN_TELEMETRY=0` to omit `utm_*` tags from console links                                                                 |
| `FILECOIN_OUTPUT`, `FILECOIN_AGENT`                 | Override output mode and agent detection                                                                                                               |
| `NO_UPDATE_NOTIFIER`, `FILECOIN_NO_UPDATE_NOTIFIER` | Disable background update checks and update notices                                                                                                    |

`filecoin` saves session keys in `config.json` inside `FILECOIN_CONFIG_DIR`, readable only by your user.
