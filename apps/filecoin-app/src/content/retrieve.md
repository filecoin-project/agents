# Retrieve and verify

Everything `filecoin` stores has a PieceCID. Unless you pass `--raw`, it also has a root CID:

- The **PieceCID** (`bafkzcib…`) identifies the exact stored bytes. The storage provider proves on chain that it still holds them.
- The **root CID** identifies the content on IPFS. By default, `filecoin` packs a file or a folder into a UnixFS CAR, and the PieceCID covers that CAR.

`filecoin put` returns two links on filecoin-api's [`/get/{cid}` route](/docs/api#retrieval), which redirects to a provider that stores the content:

- `urls.browser` is the link to share. A browser opens a CAR (a file or a folder) through [inbrowser.link](https://inbrowser.link), and renders a `--raw` file straight from the provider.
- `urls.piece` returns the exact stored bytes.

filecoin-api finds providers through its indexer, so a new piece link returns 404 until the indexer has the piece. `filecoin inspect <ref> --check` reports when the piece link answers, and `pieces` stays empty until the indexer has the put.

While the commit confirms, `filecoin put` prints an early browser link to stderr as `filecoin: link: <url>`:

- **A CAR's early link** (a file or a folder) comes once the commit is sent. It starts working shortly after, when the provider has indexed the CAR and announced it to IPFS.
- **A `--raw` file's early link** works as soon as the provider has the piece. It names the provider, so filecoin-api can redirect before its indexer catches up.

## What each way checks

| Way                                               | Who can use it                  | Gets                                                                                | Checks                                                                                                                                                                                |
| ------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filecoin get <ref>` or `filecoin get <root CID>` | Agents with a shell, and people | The file or folder, extracted (or the raw file for a `--raw` ref)                   | For a CAR, each block against its CID, from the root CID down. For a `--raw` ref, the bytes against the PieceCID. On a mismatch it keeps nothing and fails with `verification_failed` |
| `filecoin get <PieceCID>`                         | Agents with a shell, and people | The stored bytes as one file. For a file or folder stored as a CAR, that is the CAR | The bytes against the PieceCID                                                                                                                                                        |
| A CAR's `urls.browser`                            | Browser agents, and people      | The file or folder, rendered                                                        | Each block, in the browser                                                                                                                                                            |
| A `--raw` file's `urls.browser`, or `urls.piece`  | Anything that speaks HTTP       | The bytes                                                                           | Nothing                                                                                                                                                                               |

Use `filecoin get` when the content must be intact. When you hand over a link that checks nothing, say so.

`filecoin get <ref>` of a file or folder stored as a CAR works once the provider has indexed it, a few minutes after the commit. Before that, it fails with a retryable `not_found`, and `filecoin get <PieceCID>` returns the CAR.

## Find stored content

`filecoin ls` lists every piece the wallet pays for, from filecoin-api, whichever machine stored it. A piece gets a `resourceRef` only on the machine that stored it, because refs live in a local database. A new machine, or a cloud sandbox that was reset, has none. Other tools find the same pieces by wallet:

- In a browser, the dashboard's data sets page, or the WebMCP tools `list_data_sets` and `list_pieces`.
- Over MCP, `list_pieces` with the wallet as `owner`. Over HTTP, `GET /v1/{network}/pieces?owner=<wallet>` on filecoin-api.

Each piece comes with a retrieval link. `filecoin get <PieceCID>` downloads and checks one, and `filecoin get <root CID>` extracts a file or folder stored as a CAR. Neither needs a login: for content outside local state, `filecoin` finds the provider through filecoin-api.

`filecoin inspect` shows a piece that has no ref. Pass the `<dataSetId>/<pieceId>` that `ls` prints, the PieceCID, or the root CID. `--check` probes the piece link. Unlike `get`, it needs a login, because it lists only the wallet's own pieces.

## Store without the CLI

The dashboard's [upload page](/dashboard/upload) stores files in one of the wallet's data sets. A person starts the upload in the browser. The dashboard signs with an active browser session key that has `addPieces`, or asks the wallet to sign when no such key is active. It stores files, not folders. The MCP server and the REST API cannot store anything.
