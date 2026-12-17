---
name: filecoin-share-session
description: Save and share the current coding-agent session (handoff readme, artifacts, and full transcript) on Filecoin with client-side encryption, and list or restore saved sessions.
disable-model-invocation: true
---

# Share a session on Filecoin

Save and share the active coding-agent session with `filecoin` (or `npx -y filecoin` with Node.js 24+). Every archive is an encrypted folder with this layout:

```text
session/
├── readme.md
├── session.jsonl.gz
└── artifacts/
```

## Rules

- Always upload with `--encrypt`. If encryption or a Grant is unavailable, stop. Never upload a session unencrypted.
- Never request or pass wallet private keys. Keep session keys, Grants, and share links out of chat, logs, `readme.md`, and receipts.
- Keep public metadata opaque. Pass `--name "session-<session-id>"` using the session's opaque ID (such as a UUID). If the runtime has no opaque ID, generate a random UUID and use it for both `--name` and `readme.md`. Never put project names, titles, or file names in `--name` or `--group`. The `--name`, payer address, group key ID, and approximate size stay public.
- Never print raw transcript content in chat.
- Run `filecoin share` only when the user explicitly asks to share an upload. Before creating a link, warn that it cannot be revoked and exposes the whole bundle, including the raw `session.jsonl.gz` transcript (which may contain tokens, secrets, or sensitive tool output), and wait for confirmation. Open links contain the decryption key; prefer `--restricted` in shared channels or logs.
- Never repeat a failed or interrupted `filecoin put`. Resume with `filecoin operations resume <operationId>`.

## 1. Check auth, grant, and funding

Pass `--network <network>` only if the user named one. Otherwise use the CLI's configured default.

Run `filecoin status` and follow its JSON output:

- Follow `next` steps marked `by: "agent"`. Relay `by: "user"` steps and stop.
- If `session.state` is `"none"` or `"pending"`, run `filecoin login --encrypt` (or `filecoin login --check` after approval), relay the link, and stop.
- If `session.encryption.grants` has no valid Grant for the group key, run `filecoin grants request`, relay the link, and stop. When the user supplies a Grant, strip whitespace, accept only one token matching `^fgr1_[A-Za-z0-9_-]+$`, and run `filecoin grants import <grant>`.
- If `account.ready` is `false`, relay `account.fundingUrl` and stop.

## 2. Stage the session bundle

Locate the active session's transcript using an explicit path from the user or hook, or your own active session, thread, or conversation ID from the runtime environment. Never guess by picking the newest file in a folder. If you cannot verify a unique match, ask the user for the path.

Stage an immutable copy in a private `0700` temporary directory so ongoing transcript writes cannot break `operations resume`:

- Create `session/artifacts/` inside the temporary directory. Keep `artifacts/` even when empty.
- Copy the full transcript into `session/session.jsonl.gz` (gzipped by default, or uncompressed `session.jsonl` only if requested).
- Copy any session artifacts (plans, logs, screenshots, or reports) into `session/artifacts/`, using regular files and folders only and skipping hidden dotfiles and symlinks.
- If the workspace is a Git repository with uncommitted tracked changes, save `git diff HEAD` (read-only, without modifying the Git index) to `session/artifacts/changes.patch`. Omit `changes.patch` when there are no tracked uncommitted changes. Copy small relevant untracked files into `session/artifacts/` if helpful, skipping `.env`, secret files, and build outputs.

## 3. Write `readme.md`

Write `session/readme.md` using this template, filling each section with concrete facts from the session and leaving out secrets or credentials. Use the session title from the runtime if available, or write a short descriptive title:

```markdown
# <session title>

- **Date:** <UTC ISO timestamp>
- **Agent:** <agent name>
- **Session ID:** `<session-id>`
- **Workspace:** `<cwd>`
- **Repo:** `<origin remote URL without credentials>` or None
- **Git:** `<branch>` (`<commit>`) or None
- **Transcript:** `session.jsonl.gz`

## Goal

What the user set out to do.

## Summary

Short overview of the outcome and current state.

## Key decisions

- Decision and why it was made.

## Changes made

- `path/to/file`: What changed and why (note any uncommitted diff in `artifacts/changes.patch` and any untracked files).

## Verification

- Commands run and results, plus anything left unverified.

## Open items and next steps

- Remaining tasks, blockers, or follow-up questions.

## Artifacts

- `artifacts/<file>`: Short description (or `None.`).
```

## 4. Preview and upload

1. Run `filecoin put <staging-session-dir> --encrypt --name "session-<session-id>" --dry-run` (add `--network <network>` if requested). Report `estimate.network`, `estimate.size`, `estimate.files`, `estimate.cost.rateIncreasePerMonth`, `estimate.cost.lockup`, `estimate.cost.newDataSets`, and every warning. If `estimate.authorization` is not `"ready"` or `estimate.cost.ready` is `false`, follow `next` or `fundingUrl` and stop.
2. Confirm with the user before uploading, noting the cost, included artifacts, and public metadata (`--name`, payer, group key ID, and approximate size).
3. Run the same upload command without `--dry-run`, passing `--network "<estimate.network>"`.
4. If the upload fails or stops early, keep the staging directory, record `operationId`, and run `filecoin operations resume <operationId> --network "<network>"`. Find missing IDs with `filecoin operations ls --incomplete --network "<network>"`.
5. On success, delete the temporary directory and return `ref`, `pieceCid`, `rootCid`, `network`, confirmed and requested copy counts, and `urls.piece`.

## 5. Share, list, and restore

- Share only when the user explicitly asks, after warning them that the link cannot be revoked and exposes the full raw transcript in `session.jsonl.gz` (including any tokens or secrets from tool output). After confirmation, run `filecoin share <ref> --network "<network>"` (prefer `--restricted` in shared channels or logs).
- List saved sessions by paging through `filecoin ls` (pass `--network "<network>"` if specified), filtering for `session-*` names (or `session-<session-id>`), and deduplicating copies by `resourceRef` or `pieceCid`. If several distinct uploads match, ask the user to choose.
- Restore with `filecoin get "<target>" --network "<network>" --output "<new-dir>"` (prefer `resourceRef`, then `rootCid`, then `pieceCid`; `<new-dir>` must not already exist) and decompress `session.jsonl.gz`. If the user does not specify an output path, create a private `0700` temporary directory outside the workspace and pass a new path inside it so the decrypted transcript never lands in a repository checkout.
- After restoring, read `readme.md` and present a short brief to the user covering the session title, repo and commit, goal, summary, key decisions, open items, artifacts (including `artifacts/changes.patch` if present, which can be applied with `git apply`), and the local path to the restored folder. Read `session.jsonl` only if the user asks for details that `readme.md` does not cover.
