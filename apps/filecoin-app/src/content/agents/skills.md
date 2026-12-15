# Skills

The agent skill tells an agent when to use `filecoin`, which steps to follow, and which rules to keep. For commands and flags, it sends the agent to the CLI's own help, which always matches the installed version.

Install the skill with `filecoin skills install` or `npx skills`. The [agent plugin](/agents/plugin) also bundles the skill with the MCP server.

## Install

Install the skill from the installed `filecoin` CLI, or with `npx skills`:

<!-- tabs -->

### CLI

```sh
filecoin skills install
```

This command writes the bundled skill that matches your installed CLI to the current project. Add `--scope global` to install the skill for your user instead.

### npx

```sh
npx skills add filecoin-project/agents --skill filecoin
```

Add `-g` to install the skill for your user instead of the current project.

<!-- /tabs -->

Agents that support [agent skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) find the skill at [`/.well-known/agent-skills/index.json`](/.well-known/agent-skills/index.json).

## How the skill runs the CLI

The agent runs `filecoin` on `PATH`. [Install the CLI](/docs/cli#install) first. If `filecoin` is not installed, the agent falls back to `npx -y filecoin` with Node.js 24 or newer.

The first `filecoin login` asks you to [approve the agent's key](/agents#approve-the-agents-key).
