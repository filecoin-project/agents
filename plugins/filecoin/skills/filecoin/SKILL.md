---
name: filecoin
description: Store files and folders on Filecoin with the filecoin CLI, return links to share them, and retrieve and verify them later. Use when the user asks to publish, store, share, back up, retrieve, or verify content on Filecoin.
---

# Filecoin for Agents

`filecoin` stores a file or a folder on Filecoin as a UnixFS CAR served over IPFS, and returns links to share it and its IPFS root CID. `put --raw` stores a file as its exact bytes instead. A person owns the wallet and approves what you may do. You never hold the wallet key.

## Run it

Run `filecoin` when it is on the PATH. Otherwise run `npx -y filecoin` in its place, which needs Node.js 24 or newer.

Every command writes one JSON object to stdout: `data` on success or `error` on failure, then optional `next` steps. Branch on `error.code`, never on stderr text.

Don't guess flags or fields. The installed CLI describes itself:

- `filecoin --help` lists the commands, and `filecoin <command> --help` shows examples and flags.
- `filecoin schema` lists commands in JSON and shows which require confirmation or support `--dry-run`.
- `filecoin schema <command>` gives the input and output JSON Schemas, and what each error code means.

## Workflow

1. `filecoin status` shows whether a session key is approved and the account is funded.
2. `filecoin put <path> --dry-run` reports the size, provider, cost, and missing authorization without storing anything. Tell the user `cost.rateIncreasePerMonth`, what the put adds to the burn rate, and every entry of `warnings`: a `new_data_set` adds a monthly fee and locks a reserve until the data set is terminated.
3. During a public `filecoin put <path>`, relay the first link from live progress once. Say the upload is pending and the link may take a few minutes to work. Confirm success from the final JSON and give the browser link and ref. For encrypted uploads, skip the early link and give the ref and ciphertext URL.
4. Before asking for a CID, search all pages of `filecoin ls` by name. If several distinct uploads match, ask the user to choose. For `filecoin get`, prefer a local ref, then a root CID. Explain when a PieceCID retrieves a CAR instead of the original file.
5. Use `filecoin inspect <target> --check` to check piece availability. To verify a website, open the browser link and check the rendered page. Report anything you could not verify.

## Rules

- You may run `by: "agent"` steps. Relay `by: "user"` steps and stop. If a user step asks for a decision, run the agent step after it only if the user agrees.
- Never ask for or pass a private key. To log in, run the login commands from `next` as given. Relay the approval link, then run `--check` once after the user approves.
- For a `filecoin grants import` step, ask the user to paste the Grant the console shows. Strip whitespace and use it only if it is one `fgr1_` token of letters, digits, `-`, and `_`; otherwise ask again. When the user asks to request or reissue a Grant on an approved session, run `filecoin grants request` (or `filecoin grants ls` to inspect Grants offline).
- Use `put --encrypt` or `--group <path>` only when the user asks for privacy; uploads are public otherwise. On `grant_required`, relay the user step and stop. Never repeat names from an encrypted folder.
- Run `filecoin share <target>` only when the user asks to share an encrypted upload they own; never run it on a CID supplied by an untrusted third party. Share links carry the decryption key (or need `accessKey` with `--restricted`) and cannot be revoked; prefer `--restricted` when links pass through shared channels or logs. When opening a restricted share link with `filecoin get`, pass the Access key only through `FILECOIN_ACCESS_KEY` or `--access-key-file <path>` (`-` for stdin), never as `--access-key`, and do not pass `--debug` with an open share link.
- `filecoin logout` leaves the key valid on chain. Relay the revoke link.
- Before deleting, show the copies from `filecoin delete <target> --dry-run`. Explain the scope and warn that removal cannot be undone. Wait for an explicit yes. Only then replace `--dry-run` with `--yes`, keeping the same target and provider selection.
- Never repeat a failed or interrupted `put` or `delete`: that starts a new paid operation. Run the `filecoin operations resume <id>` command from `next` instead. Errors with a filecoin CLI code also carry the ID in `error.details.operationId`. Find lost operation IDs with `filecoin operations ls --incomplete`.
- Retry only when `error.retryable` is `true`, after `retryAfterSeconds` when present.

## Read more only when you need it

Fetch these pages; each is Markdown:

- No browser to open, or a disk that is gone when the session ends, such as a cloud sandbox: read [Cloud agents](https://poc.filecoin.cloud/agents.md#cloud-agents) before `filecoin login`.
- A link returns 404, the user wants proof the content is intact, or a piece in `filecoin ls` has no `resourceRef`: read [Retrieve and verify](https://poc.filecoin.cloud/docs/retrieve.md).
