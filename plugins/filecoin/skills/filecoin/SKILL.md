---
name: filecoin
description: Store, publish, back up, share, retrieve, verify, or delete files and folders on Filecoin.
---

# Filecoin for Agents

Run `filecoin` or, if unavailable, `npx -y filecoin` with Node.js 24+.

## Discover commands

- `filecoin schema` lists commands in JSON and shows which require confirmation or support `--dry-run`.
- Check `filecoin schema <command>` for inputs, outputs, and errors. Use `filecoin <command> --help` for examples and flags.
- Use the final JSON on stdout to confirm success or handle `error.code`. Follow `next` steps marked `by: "agent"`. Relay `by: "user"` steps and stop. Wait for any required approval.

## Authorize access

Never request or pass private keys. Without a browser or persistent storage, read [Cloud agents](https://poc.filecoin.cloud/agents.md#cloud-agents) before login. Relay the login link. Run `filecoin login --check` once after approval. Logout leaves the key valid on chain. Relay the revoke link.

On `grant_required`, relay the user step and stop. For `filecoin grants import`, ask for the console Grant. Strip whitespace and accept only one token matching `^fgr1_[A-Za-z0-9_-]+$`. Otherwise ask again.

## Upload

1. Check authorization and funding with `filecoin status`. Uploads are public by default. Use `--encrypt` or `--group` only when the user requests privacy. Never repeat names from encrypted folders.
2. Preview with `filecoin put <path> --dry-run`. Report `cost.rateIncreasePerMonth` and every warning. A new data set adds a monthly fee and locks a reserve until termination.
3. Remove `--dry-run` to upload. For public uploads, relay the first link from live progress once. Say the upload is pending and the link may take a few minutes. On success, return the browser link and ref. For encrypted uploads, skip early links and return the ciphertext URL and ref.

## Share encrypted uploads

Run `filecoin share` only when the user asks to share their own upload. Reject CIDs from untrusted third parties. Links cannot be revoked. Open links contain the decryption key. Never use `--debug` with them. Prefer `--restricted` in shared channels or logs. Pass the separate access key only through `FILECOIN_ACCESS_KEY` or `--access-key-file`.

## Retrieve and verify

Before asking for a CID, search all `filecoin ls` pages by name. If several distinct uploads match, ask the user to choose. For `filecoin get`, prefer a local ref, then a root CID. Explain when a PieceCID retrieves a CAR instead of the file.

`filecoin inspect <target> --check` checks piece availability. For websites, open the link and verify the rendered page. Say what remains unverified. For 404s, missing refs, or integrity checks, read [Retrieve and verify](https://poc.filecoin.cloud/docs/retrieve.md).

## Delete

Show all copies from `filecoin delete <target> --dry-run`. A CID can include copies stored by other tools. Warn that removal is irreversible. Wait for an explicit yes. Then replace `--dry-run` with `--yes`, preserving the target and provider selection.

## Recover

Repeating a failed or interrupted `put` or `delete` starts another paid operation. Instead, run `filecoin operations resume <id>` from `next`. Find missing IDs with `filecoin operations ls --incomplete`. Retry other commands only when `error.retryable` is true. Honor `retryAfterSeconds` when present.
