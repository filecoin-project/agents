# Skills

The agent skills tell an agent when to use `filecoin`, which steps to follow, and which rules to keep. For commands and flags, they send the agent to the CLI's own help, which always matches the installed version.

- `filecoin`: store, share, retrieve, verify, and delete files and folders on Filecoin.
- `filecoin-share-session`: save and share the current coding-agent session (`readme.md`, `artifacts/`, and `session.jsonl.gz`) with client-side encryption, and list or restore saved sessions. Runs only when you invoke it explicitly.

Install the skills with `filecoin skills install` or `npx skills`. The [agent plugin](/agents/plugin) also bundles the skills with the MCP server.

## Install

Install the skills from the installed `filecoin` CLI, or with `npx skills`:

<!-- tabs -->

### CLI

```sh
filecoin skills install
```

This command writes the bundled skills that match your installed CLI to the current project. Add `--scope global` to install the skills for your user instead.

### npx

```sh
npx skills add filecoin-project/agents
```

Pass `--skill filecoin` or `--skill filecoin-share-session` to install one skill. Add `-g` to install for your user instead of the current project.

<!-- /tabs -->

Agents that support [agent skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) find the skills at [`/.well-known/agent-skills/index.json`](/.well-known/agent-skills/index.json).

## How the skills run the CLI

The agent runs `filecoin` on `PATH`. [Install the CLI](/docs/cli#install) first. If `filecoin` is not installed, the agent falls back to `npx -y filecoin` with Node.js 24 or newer.

The first `filecoin login` asks you to [approve the agent's key](/agents#approve-the-agents-key).
