# Agents

Pick the way in that matches what your agent can do. In every case, a person owns the wallet and approves what the agent may do. The agent never holds the wallet key.

| Agent                                                   | What it can do                                               | Way in                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Local agent, such as Claude Code, Codex, or Cursor      | Run a shell, keep files, and open pages for you              | [Agent plugin](/agents/plugin), or the CLI and the [agent skill](/agents/skills) |
| Cloud agent, such as a coding agent in a hosted sandbox | Run a shell, but its files are gone when the session ends    | [CLI with a key from secrets](#cloud-agents)                                     |
| Browser agent                                           | Read and use web pages in the browser that holds your wallet | [Web app's WebMCP tools](#browser-agents)                                        |
| Chat app with connectors, such as Claude or ChatGPT     | Call remote tools                                            | [MCP server](/agents/mcp), read-only                                             |

To set up a local or cloud agent, paste the prompt from [Set up your agent](/docs/getting-started#set-up-your-agent). [Retrieve and verify](/docs/retrieve) compares what each way can store, retrieve, and check.

<!-- cards -->

- [Agent plugin](/agents/plugin): Install the agent skill and the MCP server together in supported agents, such as Claude Code, Codex, and Cursor.
- [Skills](/agents/skills): Install the agent skill alone in any agent with a shell.
- [MCP](/agents/mcp): Add read-only tools to a chat app or an editor.
- [Markdown and agent discovery](/agents/discovery): Read the docs as Markdown, and find the files that describe the site to agents.

<!-- /cards -->

## Cloud agents

A cloud agent has a shell, so it uses the same CLI, [agent skill](/agents/skills), and [MCP server](/agents/mcp) as a local agent. It has no browser to open for you, and its disk resets when the session ends. `filecoin login` saves the session key on that disk, so each session would ask you to approve a new key.

To keep access across sessions, configure the cloud agent's environment:

1. On the Filecoin Pay console's [session keys page](https://pay.filecoin.cloud/console/session-keys), select **New session key** and authorize it with your wallet on the network the agent will use. Grant `createDataSet` and `addPieces`, plus `schedulePieceRemovals` if the agent should delete files. The console shows `SESSION_KEY` and `WALLET_ADDRESS` once.
2. In the agent's environment settings, add `SESSION_KEY` as `FILECOIN_SESSION_KEY` and `WALLET_ADDRESS` as `FILECOIN_ROOT_ADDRESS`. For mainnet, also add `FILECOIN_NETWORK=mainnet`. The agent's commands must be able to read these variables at runtime. A secret that only the setup script sees, or that the agent sees as a placeholder, doesn't work. If teammates share the environment, save `FILECOIN_SESSION_KEY` as a personal secret. Any task that reads it can store files your wallet pays for.
3. For future sessions, add the `filecoin` [agent skill](/agents/skills) from `filecoin-project/agents` and the [MCP server](/agents/mcp) at `https://mcp.filecoin.io` in your cloud agent's account settings. You can also install the CLI in the sandbox setup script.

The agent then skips `filecoin login` and runs `filecoin status` to confirm that the key works. The key expires and cannot withdraw or transfer funds. Revoke the key on the same page to stop new spending. Never paste the key into a chat.

If the platform cannot pass private runtime environment variables to the agent's commands, use a per-session login instead. The agent runs `filecoin login --name "<agent> temp cloud session" --days 1` for a temporary session key that expires in 1 day and resets when the sandbox ends.

A new session still sees what earlier sessions stored with `filecoin ls`. See [Find stored content](/docs/retrieve#find-stored-content) to download those files in a fresh sandbox.

## Browser agents

The [web app](/docs/app) registers [WebMCP](https://webmachinelearning.github.io/webmcp/) tools. A browser agent can prepare a setup request without building a URL, and read the account, its data sets and pieces, and its session keys. The tools never sign anything. [Web app](/docs/app#webmcp-tools) lists them. WebMCP is an early preview that works in Chrome 149 and later. In other browsers, the agent opens a [setup link](/docs/app#setup-links).

A browser agent cannot run the CLI. To store files while the agent watches, use the dashboard's [upload page](/dashboard/upload). A CAR's browser link checks each block in the browser.

## Approve the agent's key

The agent never holds your wallet key. It creates a limited session key and asks you to approve it:

1. The agent starts login and gives you an approval link.
2. You open the link, connect your wallet on the [Filecoin Pay console](https://pay.filecoin.cloud/console), and approve the session key, storage approval, and deposit.
3. The agent confirms the approval and can then store files for you.

Whenever the account needs more funds, the agent gives you a prefilled funding link. To stop new spending at any time, revoke the key on the console's [session keys page](https://pay.filecoin.cloud/console/session-keys).

## Why store on Filecoin

An agent usually keeps its files in its session, its sandbox, or a vendor's storage. When the session or the sandbox ends, the files are gone. Files that `filecoin` stores have these properties:

- **They outlive the agent.** They stay stored after the session ends or the tool changes, for as long as your deposit pays for them.
- **Anyone with the link can fetch them.** Another agent, a model, or a teammate can fetch the files without a login. Unless you pass `--raw`, each upload also gets an IPFS root CID, so IPFS tools can fetch it.
- **No single company holds them.** Two independent storage providers each keep a copy.
- **You can check them.** Each provider proves on chain, on a schedule, that it still holds the data. `filecoin get` checks each block against its CID as it downloads.

Agents store files like these:

- Outputs that a person or another agent needs later, such as reports, datasets, and build artifacts.
- State that must survive a restart, such as logs and memory files.
- Metadata for an agent's onchain identity, such as an [ERC-8004](https://eips.ethereum.org/EIPS/eip-8004) registration file.

## Common questions

### Does each upload need my approval?

No. You approve the agent's key and fund the account once. After that, the agent stores files and pays from the deposit until the key expires or the funds run out.

### Does the agent hold FIL or USDFC?

No. You keep FIL and USDFC in your wallet, and you deposit USDFC into Filecoin Pay to pay for storage. The agent's session key cannot withdraw or transfer funds, but it can spend your Filecoin Pay deposit on storage fees and [lockups](/docs/cli#lockup) until it expires or you revoke it. Expiry and revocation stop new spending. Existing storage keeps charging from the deposit until you remove the pieces or terminate the data set.

### How do I know the data is still stored?

Each storage provider proves on chain, on a schedule, that it still holds the data. These proofs use Proof of Data Possession (PDP). When you download a file with `filecoin get`, the CLI also checks each block against its CID.
