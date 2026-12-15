# Agent setup guide

Follow these steps to set up `filecoin` for your user. `filecoin` stores files and folders on Filecoin and returns links to share.

A person owns the wallet and approves what you may do. Never ask for a wallet private key, a session key, or a seed phrase in the chat. The `filecoin` CLI uses a scoped, expiring session key. The key cannot withdraw or transfer funds, but it can spend the Filecoin Pay deposit on storage fees and [lockups](https://poc.filecoin.cloud/docs/cli.md#lockup) until it expires or the owner revokes it.

Start with [Install](#install). Then follow [Local computer](#local-computer) if your disk persists between sessions, or [Cloud sandbox](#cloud-sandbox) if your disk resets when the session ends. Finish with [Check status](#check-status).

## Install

Tell the user what you are about to install before running install commands. You load the installed skill and MCP server in your next session, so follow the rest of this guide to finish setup in this session.

1. **Install the CLI.** Check whether `filecoin` is on `PATH` with `command -v filecoin`, or `where.exe filecoin` on Windows. If it is missing, fetch [CLI install](https://poc.filecoin.cloud/docs/cli.md#install) and install the standalone binary for this OS.
   - On macOS or Linux, if `~/.local/bin` is not on `PATH`, run `export PATH="$HOME/.local/bin:$PATH"` for this session and, on a local computer, tell the user to add it to their shell profile.
   - On Windows, prepend `$env:USERPROFILE\.local\bin` to `PATH` for this session or call `%USERPROFILE%\.local\bin\filecoin.exe` directly.
   - Fall back to `npm install -g filecoin` only on an unsupported platform.
   - Fall back to `npx -y filecoin` for every `filecoin` command below only if the user refuses to install the CLI, or if installing it is blocked.
   - Before using `npm` or `npx -y filecoin`, run `node --version`. On a local computer, never install Node.js yourself. If Node.js is missing or older than 24, tell the user to install Node.js 24 or newer and stop. In a cloud sandbox, install the current LTS version for this session and tell the user to set Node.js 24 or newer in the cloud agent's environment settings.

2. **Install the skill.** Follow [Skills install](https://poc.filecoin.cloud/agents/skills.md#install) to install the `filecoin` skill globally with `filecoin skills install --scope global`. If a cloud sandbox cannot install tools, fetch `https://poc.filecoin.cloud/.well-known/agent-skills/filecoin/SKILL.md` for this session instead.

3. **Add the MCP server.** Fetch [MCP install](https://poc.filecoin.cloud/agents/mcp.md#install) and add `https://mcp.filecoin.io` as a read-only Streamable HTTP server for your agent, or give the user the URL. If your agent can't use MCP, fall back to the read-only [REST API](https://poc.filecoin.cloud/docs/api.md) at `https://api.filecoin.io`.

## Local computer

Run `filecoin login`. If it returns an approval link, give the user the link and stop until they say that they approved it, then run `filecoin login --check` once. If `login` or `login --check` returns `permission_denied`, ignore its `next` steps and go to [Check status](#check-status).

## Cloud sandbox

Files that you install on disk disappear when the session ends.

1. Run `filecoin status`. If `data.session.state` is `active`, or if the command returns `invalid_input` for `sessionKey` or `rootAddress`, go straight to [Check status](#check-status).

2. Fetch [Cloud agents](https://poc.filecoin.cloud/agents.md#cloud-agents) and choose how to authorize the session key:
   - **Persistent environment variables.** Ask whether the platform can pass private environment variables to your commands at runtime, not only to setup scripts or as placeholders. If it can, walk the user through steps 1 to 3 of [Cloud agents](https://poc.filecoin.cloud/agents.md#cloud-agents) to add `FILECOIN_SESSION_KEY`, `FILECOIN_ROOT_ADDRESS`, optional `FILECOIN_NETWORK=mainnet`, and future-session skill and MCP settings. Never ask them to paste `FILECOIN_SESSION_KEY` into the chat. Stop until they add the variables or start a new session with them, then go to [Check status](#check-status).
   - **Per-session login.** If the platform can't pass private runtime environment variables, tell the user that you will log in for this session only, and that the key resets when the sandbox ends. Run `filecoin login --name "<agent> temp cloud session" --days 1`, replacing `<agent>` with your agent's name. Give the user the approval link and stop until they say that they approved it, then run `filecoin login --check` once. If `login` or `login --check` returns `permission_denied`, ignore its `next` steps. Then go to [Check status](#check-status).

## Check status

1. Run `filecoin status`. Check that `data.session.scopes.createDataSet` and `data.session.scopes.addPieces` have expiry dates, ignoring `terminateService`, and that `data.account.ready` is `true`.
   - If `data.session.state` is `none` or the error is `invalid_input` for `sessionKey` or `rootAddress`, ask the user to verify the cloud environment variables without printing them, or use per-session `filecoin login --name "<agent> temp cloud session" --days 1`.
   - If `data.account.ready` is `false`, give the user `data.account.fundingUrl`, stop until they finish, and re-run `filecoin status`.

2. Test read-only access. Call MCP `get_status` if loaded, or check `curl -sf https://mcp.filecoin.io/server-card`. If MCP isn't supported or fails, check `curl -sf https://api.filecoin.io/health` and use the read-only [REST API](https://poc.filecoin.cloud/docs/api.md) at `https://api.filecoin.io`.

3. Once status is ready, tell the user setup is done and offer to store a file or a folder. Follow the `filecoin` skill at `https://poc.filecoin.cloud/.well-known/agent-skills/filecoin/SKILL.md` for storing, retrieving, and verifying.

Every command writes one JSON object, with `data` or `error`, then optional `next` steps. Give the user each step that is marked `by: "user"`, unless a step above says otherwise. `filecoin --help` lists the commands, and `filecoin <command> --help` shows examples and flags. The [CLI](https://poc.filecoin.cloud/docs/cli.md) page explains how they work.
