# Web app

[filecoin-app](https://poc.filecoin.cloud) has three parts:

- **Explorer** (`/mainnet`, `/calibration`): public pages for data sets, pieces, storage providers, Filecoin Pay rails and settlements, session keys, and each address. Search with `/` or ⌘K from any page.
- **Dashboard** (`/dashboard`): connect a wallet to manage your Filecoin Pay account, the Warm Storage approval, data sets, uploads, rails, and session keys.
- **Setup page** (`/dashboard/setup`): review a request from the CLI or a browser agent.

## Session keys

A session key lets a tool sign storage requests for your wallet. It can hold permissions to create data sets, add pieces, schedule piece removals, and end service. It cannot withdraw or transfer funds, but it can spend your Filecoin Pay deposit on storage fees and [lockups](/docs/cli#lockup) until it expires or you revoke it. Keys you make in the dashboard stay in this browser. Keys that a tool makes, such as `filecoin login`, stay on that tool's machine.

The session keys page lists every key your wallet approved, with when each permission expires. Revoke a key there to stop the tool from starting new storage actions. Existing storage keeps charging from the deposit until you remove the pieces or terminate the data set.

## Setup links

Set `FILECOIN_CONSOLE_URL=https://poc.filecoin.cloud` to open the CLI's [Filecoin Pay console](https://pay.filecoin.cloud/console) links in the app. Use the origin without a path. The default CLI destination remains `https://pay.filecoin.cloud`.

- `/console` opens the dashboard.
- `/console/setup` opens `/dashboard/setup` for login, encryption Grants, or funding. Browser agents can also open this page with `prepare_setup_request`.
- `/console/session-keys?revoke=<address>&network=<network>` opens a review of that key's active permissions. Check the address and network before you click **Revoke**.

Review each requested step before you sign. You can shorten a session key's lifetime or drop permissions. If your wallet holds enough USDFC, you can approve Warm Storage and deposit in one transaction.

For encrypted login, the app checks the session key's signature before you can approve anything. The Grant expires with the earliest requested permission. A Grant-only request skips authorization and lets you choose the expiry. Copy the Grant into your CLI before you leave or reload the page. The app keeps it only for this visit. Revoking a session key cannot take back encryption keys the recipient already has.

| Parameter               | Meaning                                                                                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`               | `mainnet` or `calibration`. Required when the link includes any parameter. A bare `/dashboard/setup` link uses the wallet's network. The page asks to switch the wallet when it is on the other network                          |
| `authorize` or `signer` | Session key address to approve. The private key stays with the tool that made it                                                                                                                                                 |
| `scopes`                | Comma-separated permissions from `createDataSet`, `addPieces`, `schedulePieceRemovals`, and `terminateService`. Omit for a Grant-only request. The app drops unknown IDs and refuses an empty list.                              |
| `pubkey`, `pubkeysig`   | The session key's public encryption key and its signature over that key                                                                                                                                                          |
| `node`, `maxdepth`      | The requested `groupKey` or `group:<path>` and the maximum delegation depth. The CLI requests zero further delegations.                                                                                                          |
| `name`                  | Suggested session key name, up to 64 characters, recorded on chain. Default: `filecoin-app`                                                                                                                                      |
| `days`                  | Suggested days until the approval expires, up to 365. Default: 30                                                                                                                                                                |
| `deposit`               | USDFC to add to Filecoin Pay, as a decimal amount                                                                                                                                                                                |
| `balance`               | USDFC the account needs available in Filecoin Pay                                                                                                                                                                                |
| `operator`              | `fwss`. Without `deposit` or `balance`, the link asks only for the Warm Storage approval                                                                                                                                         |
| `approval`              | `unlimited`: Warm Storage counts as approved only without spending limits. If yours has limits, the page shows them and offers to remove them. Without `deposit` or `balance`, this also asks only for the Warm Storage approval |

If a required parameter is missing or invalid, the app refuses the whole request and explains why. Ask the tool for a new link. Unusable `name` or `days` values fall back to their defaults.

## WebMCP tools

filecoin-app registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools, so a browser agent can prepare a setup request and read the account and its storage:

| Tool                    | Where              | What it does                                                                                |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| `prepare_setup_request` | Every page         | Opens setup for authorization, approval, or funding. It never signs anything                |
| `get_setup_status`      | `/dashboard/setup` | Reports whether a wallet is connected and on the right network, and the status of each step |
| `get_account_summary`   | Every page         | Reports a wallet's Filecoin Pay funds, monthly spend, runway, and Warm Storage approval     |
| `list_data_sets`        | Every page         | Lists a wallet's data sets                                                                  |
| `list_pieces`           | Every page         | Lists a data set's pieces, each with a retrieval link                                       |
| `lookup_piece`          | Every page         | Finds the data sets that hold a PieceCID v2                                                 |
| `list_session_keys`     | Every page         | Lists the session keys a wallet approved                                                    |

The read tools default to the connected wallet. For the network, they use the network in the page address, then the wallet's network, then `mainnet`. WebMCP is an early preview. It works in Chrome 149 and later on poc.filecoin.cloud, and in the ChatGPT desktop app's browser, where the tools are called site tools. Other browsers ignore the tools, and agents use setup links instead.
