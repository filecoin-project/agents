# Retrieve and verify

Everything `filecoin` stores has a **PieceCID** (`bafkzcib…`) for the exact stored bytes, which storage providers prove on chain. Unless you pass `--raw`, `filecoin` packs files and folders into an IPFS archive (CAR) and also gives them a **root CID** for IPFS retrieval.

## Retrieval links

Public uploads return two links through the [API](/docs/api#retrieval), which redirects to a storage provider:

- **`urls.browser`** is the link to share. Normal uploads open through [filecoin.page](https://filecoin.page). `--raw` files open straight from the provider.
- **`urls.piece`** returns the exact stored bytes.

Encrypted uploads return only `urls.piece`, because a browser cannot read ciphertext without a key. Run `filecoin share <ref>` to create a share link that opens in [filecoin.page](https://filecoin.page).

While an upload finishes, `filecoin put` prints an early link you can share right away. New links can return `404` for a few minutes while the provider and indexer catch up. Run `filecoin inspect <ref> --check` to see when a link is ready.

## What each way checks

| Way                                                                    | Gets                                                               | Checks                                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `filecoin get <ref>` or `filecoin get <root CID>`                      | The file or folder. Decrypts encrypted uploads with your Grants    | Each block against its CID, or the whole file against its PieceCID for `--raw`. Keeps nothing on failure |
| `filecoin get <PieceCID>`                                              | The stored bytes as one file, or the decrypted upload if encrypted | All bytes against the PieceCID                                                                           |
| `filecoin get <share link>` or a share link in a browser               | The decrypted file or folder without a login                       | Each block and its encryption tags                                                                       |
| A normal `urls.browser` link in [filecoin.page](https://filecoin.page) | The file or folder rendered in the browser                         | Each block in the browser                                                                                |
| `urls.piece`, or a `--raw` file's `urls.browser`                       | The raw bytes over HTTP                                            | Nothing                                                                                                  |

Use `filecoin get` or a [filecoin.page](https://filecoin.page) link when integrity matters.

Extracting a new upload with `filecoin get <ref>` or `filecoin get <root CID>` works once the provider indexes it, a few minutes after upload. Until then, `filecoin get <PieceCID>` downloads the stored archive directly.

## Find stored content

`filecoin ls` lists everything your wallet has stored, whichever machine or tool stored it. Local `res_…` refs exist only on the machine that uploaded the file, so a new computer or a fresh cloud sandbox does not have them.

You can also browse your stored files by wallet in other places:

- In a browser, open the [dashboard](/dashboard) data sets page, or use the WebMCP tools `list_data_sets` and `list_pieces`.
- Over [MCP](/agents/mcp), call `list_pieces`. Over HTTP, use the [REST API](/docs/api).

`filecoin get` downloads by local ref, root CID, PieceCID, or share link. Downloading public content or a share link needs no login. Encrypted uploads opened without a share link need a session with a matching Grant.

`filecoin inspect` shows details and links for any upload your wallet owns. Pass a ref, `<dataSetId>/<pieceId>` from `filecoin ls`, a PieceCID, or a root CID. Add `--check` to test whether the piece link answers.
