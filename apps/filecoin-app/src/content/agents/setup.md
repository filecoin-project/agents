# Agent setup guide

Follow these steps to set up `filecoin` for your user. `filecoin` stores files and folders on Filecoin and returns links to share.

A person owns the wallet and approves what you may do. Never ask for a wallet private key, a session key, or a seed phrase in the chat. The `filecoin` CLI uses a scoped, expiring session key. The key cannot withdraw or transfer funds, but it can spend the Filecoin Pay deposit on storage fees and [lockups](https://poc.filecoin.cloud/docs/cli.md#lockup) until it expires or the owner revokes it.

Follow [Local computer](#local-computer) if your disk persists between sessions, or [Cloud sandbox](#cloud-sandbox) if your disk resets when the session ends. Then finish with [Check status](#check-status).

## Local computer

1. Run `node --version`. Never install Node.js yourself. If Node.js is missing or older than 24, tell the user to install Node.js 24 or newer and stop.

2. Tell the user what you are about to install, then install it for your agent. You load what you installed in your next session, so follow the rest of this guide to finish setup in this session.

   If your agent is in this table, install the [agent plugin](https://poc.filecoin.cloud/agents/plugin). The plugin includes both the agent skill and the read-only MCP server:

   | Agent              | Target           |
   | ------------------ | ---------------- |
   | Claude Code        | `claude-code`    |
   | Codex              | `codex`          |
   | Cursor             | `cursor`         |
   | GitHub Copilot CLI | `github-copilot` |
   | Grok Build         | `grok`           |
   | Kimi Code          | `kimi`           |
   | Visual Studio Code | `vscode`         |

   Replace `<target>` with your agent's target:

   ```sh
   DO_NOT_TRACK=1 npx -y plugins add filecoin-project/agents --target <target> --yes
   ```

   If the plugin install succeeds, go to step 3. Don't install the skill or MCP server separately.

   Otherwise, or if `plugins add` fails, install the [agent skill](https://poc.filecoin.cloud/agents/skills) globally:

   ```sh
   npx -y skills add filecoin-project/agents --skill filecoin -g -y
   ```

   Then add the read-only [MCP server](https://poc.filecoin.cloud/agents/mcp). Replace `<agent>` with your agent's name from `npx -y add-mcp list-agents`:

   ```sh
   npx -y add-mcp https://mcp.filecoin.io -g -y -a <agent>
   ```

   If your agent is not listed, or the command fails, add `https://mcp.filecoin.io` to your agent's MCP settings as a Streamable HTTP server, or give the user the URL. If your agent can't use MCP, fall back to the read-only [REST API](https://poc.filecoin.cloud/docs/api.md) at `https://api.filecoin.io`.

3. Run `npx -y filecoin login`. If it returns an approval link, give the user the link and stop until they say that they approved it, then run `npx -y filecoin login --check` once. If `login` or `login --check` returns `permission_denied`, ignore its `next` steps and go to [Check status](#check-status).

## Cloud sandbox

Files that you install on disk disappear when the session ends.

1. Run `node --version`. If Node.js is missing or older than 24, install the current LTS version for this session. Also tell the user to set Node.js 24 or newer in the cloud agent's environment settings.

2. Run `npx -y filecoin status`. If `data.session.state` is `active`, or if the command returns `invalid_input` for `sessionKey` or `rootAddress`, go straight to [Check status](#check-status).

3. Set up the skill and MCP access:
   - **For this session.** If the sandbox can install tools, install the [agent skill](https://poc.filecoin.cloud/agents/skills) and add the [MCP server](https://poc.filecoin.cloud/agents/mcp) at `https://mcp.filecoin.io`, following step 2 of [Local computer](#local-computer). Otherwise, fetch the skill from `https://poc.filecoin.cloud/.well-known/agent-skills/filecoin/SKILL.md` for this session and use the read-only [REST API](https://poc.filecoin.cloud/docs/api.md) at `https://api.filecoin.io`.
   - **For future sessions.** Tell the user to add the `filecoin` [agent plugin](https://poc.filecoin.cloud/agents/plugin) from `filecoin-project/agents` in their cloud agent's account settings. If the platform doesn't support plugins, they add the skill from `filecoin-project/agents` and `https://mcp.filecoin.io` as an MCP server or connector.

4. Choose how to authorize the session key:
   - **Persistent environment variables.** Ask whether the platform can pass private environment variables to your commands at runtime, not only to setup scripts or as placeholders. If it can, tell the user to open the Filecoin Pay console's [session keys page](https://pay.filecoin.cloud/console/session-keys), select **New session key**, and authorize it with their wallet. They grant `createDataSet` and `addPieces`, plus `schedulePieceRemovals` if you should delete files. The console shows `SESSION_KEY` and `WALLET_ADDRESS` once. They add `SESSION_KEY` as `FILECOIN_SESSION_KEY` and `WALLET_ADDRESS` as `FILECOIN_ROOT_ADDRESS`, plus `FILECOIN_NETWORK=mainnet` for mainnet. Tell them to keep `FILECOIN_SESSION_KEY` private, as a personal value if teammates share the environment, and never paste it into the chat. Stop until they add the variables or start a new session with them, then go to [Check status](#check-status).
   - **Per-session login.** If the platform can't pass private runtime environment variables, tell the user that you will log in for this session only, and that the key resets when the sandbox ends. Run `npx -y filecoin login --name "<agent> temp cloud session" --days 1`, replacing `<agent>` with your agent's name. Give the user the approval link and stop until they say that they approved it, then run `npx -y filecoin login --check` once. If `login` or `login --check` returns `permission_denied`, ignore its `next` steps. Then go to [Check status](#check-status).

## Check status

1. Run `npx -y filecoin status`. Check that `data.session.scopes.createDataSet` and `data.session.scopes.addPieces` have expiry dates, ignoring `terminateService`, and that `data.account.ready` is `true`.
   - If `data.session.state` is `none` or the error is `invalid_input` for `sessionKey` or `rootAddress`, ask the user to verify the cloud environment variables without printing them, or use per-session `npx -y filecoin login --name "<agent> temp cloud session" --days 1`.
   - If `data.account.ready` is `false`, give the user `data.account.fundingUrl`, stop until they finish, and re-run `npx -y filecoin status`.

2. Test read-only access. Call MCP `get_status` if loaded, or check `curl -sf https://mcp.filecoin.io/server-card`. If MCP isn't supported or fails, check `curl -sf https://api.filecoin.io/health` and use the read-only [REST API](https://poc.filecoin.cloud/docs/api.md) at `https://api.filecoin.io`.

3. Once status is ready, tell the user setup is done and offer to store a file or a folder. Follow the `filecoin` skill at `https://poc.filecoin.cloud/.well-known/agent-skills/filecoin/SKILL.md` for storing, retrieving, and verifying.

Every command writes one JSON object, with `data` or `error`, then optional `next` steps. Give the user each step that is marked `by: "user"`, unless a step above says otherwise. `npx -y filecoin --help` lists the commands, and `npx -y filecoin <command> --help` shows examples and flags. The [CLI](https://poc.filecoin.cloud/docs/cli.md) page explains how they work.
