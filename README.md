# ⨎ Filecoin for Agents

Tools that let AI agents, and the people who run them, store and retrieve data on [Filecoin](https://docs.filecoin.cloud/). The `filecoin` CLI uploads files and folders to a storage provider and returns retrieval URLs. An agent plugin brings its skills to Claude Code, Codex, and other clients. A read-only REST API and MCP server expose providers, data sets, pieces, and payment rails. A web app pairs an explorer for that data with a wallet dashboard for Filecoin Pay.

Bun manages the workspaces and Turborepo runs their tasks. The CLI, the API client, the encryption, CAR, and UnixFS packages publish to npm, the plugin installs from this repository, and the apps stay private.

## Packages

Packages under `packages/` publish to npm.

| Directory                                                                | npm                                                                                          | Contents                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [`packages/filecoin-cli`](packages/filecoin-cli/README.md)               | [`filecoin`](https://www.npmjs.com/package/filecoin)                                         | `filecoin`, a CLI that stores files and folders on Filecoin and returns retrieval URLs. People and agents both run it. |
| [`packages/filecoin-api-client`](packages/filecoin-api-client/README.md) | [`@filecoin-project/api-client`](https://www.npmjs.com/package/@filecoin-project/api-client) | A typed filecoin-api client generated from the API's OpenAPI document.                                                 |
| [`packages/encryption`](packages/encryption/README.md)                   | [`@filecoin-project/encryption`](https://www.npmjs.com/package/@filecoin-project/encryption) | Filecoin's encrypted upload format: group keys, Grants, FEE envelopes, the inner CAR, and share links.                 |
| [`packages/car`](packages/car/README.md)                                 | [`@filecoin-project/car`](https://www.npmjs.com/package/@filecoin-project/car)               | Strict CARv1 header codec, section framing, streaming reader, push-based block indexer, and writer.                    |
| [`packages/unixfs`](packages/unixfs/README.md)                           | [`@filecoin-project/unixfs`](https://www.npmjs.com/package/@filecoin-project/unixfs)         | Zero-dependency strict UnixFS v1, DAG-PB, HAMT, importer, exporter, and block verification.                            |

## Apps

Apps under `apps/` are private Cloudflare Workers.

| Directory                                            | Hosts                                | Contents                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`apps/filecoin-api`](apps/filecoin-api/README.md)   | `api.filecoin.io`, `mcp.filecoin.io` | A REST API and an MCP server for providers, data sets, pieces, Filecoin Pay rails, and session keys.                                                                    |
| [`apps/filecoin-app`](apps/filecoin-app/README.md)   | `poc.filecoin.cloud`                 | A proof-of-concept web app built on the other components here. It reads filecoin-api through the API client, serves the plugin's agent skills, and documents the CLI.   |
| [`apps/filecoin-page`](apps/filecoin-page/README.md) | `filecoin.page`                      | A browser gateway. A service worker fetches content from storage providers and verifies it, renders websites, files, and folders, and decrypts share links in the page. |

[Deployments and domains](docs/filecoin/deployments.md) shows how the apps and their domains relate, and lists every hostname, including the `filecoin.cloud` ones kept for older links.

## Plugins

Each plugin under `plugins/` carries two manifests: `plugin.json` in the [Agent Plugins](https://agent-plugins.org) format, which Codex and other clients read, and `.claude-plugin/plugin.json` in the [Claude Code plugin](https://code.claude.com/docs/en/plugins) format. The repository root is their marketplace for both, through [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) for Claude Code and [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json) for Codex.

| Directory                                        | Contents                                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [`plugins/filecoin`](plugins/filecoin/README.md) | The filecoin agent plugin. It bundles the agent skills and connects filecoin-api's MCP server. |

In Claude Code:

```sh
claude plugin marketplace add filecoin-project/agents
claude plugin install filecoin@filecoin
```

In Codex:

```sh
codex plugin marketplace add filecoin-project/agents
codex plugin add filecoin@filecoin
```

## Skills

The agent skills live in [`plugins/filecoin/skills`](plugins/filecoin/skills). That directory is their only source, and every install path reads it.

| Skill                                                                               | Contents                                                                                                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`filecoin`](plugins/filecoin/skills/filecoin/SKILL.md)                             | Store files and folders on Filecoin with the `filecoin` CLI, share links to them, and retrieve and verify them later.                                  |
| [`filecoin-share-session`](plugins/filecoin/skills/filecoin-share-session/SKILL.md) | Save and share the current coding-agent session (`readme.md`, `artifacts/`, and `session.jsonl.gz`) with client-side encryption, and restore it later. |

Install the skills without the plugin in any of these ways:

| Command or URL                               | Source                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `npx skills add filecoin-project/agents`     | This repository, through the plugin's entry in [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json)      |
| `filecoin skills install`                    | The copy bundled with the CLI at build time                                                                              |
| `/.well-known/agent-skills/` on filecoin-app | The [agent skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) index that filecoin-app publishes |

A new skill must also be listed in the marketplace entry's `skills`; `bun run check:plugin` fails until it is.

## Documentation

| Document                                                                          | Contents                                                                                                                              |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| [Filecoin for Agents overview](docs/filecoin/README.md)                           | The CLI, REST API, MCP server, and app, with the assumptions, compromises, open questions, and follow-up work of the proof of concept |
| [CLI architecture](docs/filecoin/architecture.md)                                 | Modules, login, put, get, and delete flows, state, recovery, and verification                                                         |
| [Deployments and domains](docs/filecoin/deployments.md)                           | Where filecoin-api and filecoin-app run, and the hostnames that serve them                                                            |
| [Agent support on docs.filecoin.io](docs/filecoin/filecoin-docs-agent-support.md) | Research for the Filecoin docs team on what docs.filecoin.io gives agents                                                             |

## Build and check

Install Bun 1.5.0 and Node.js 24 or newer. CI uses Node.js 26 for Vitest and the Cloudflare CLI. Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run playwright install chromium
bun run build
bun run verify
```

Bun installs dependencies in isolated workspaces. Edit shared versions in `workspaces.catalog` in [package.json](package.json), then run `bun install` and commit [bun.lock](bun.lock). Only the [release workflow](.github/workflows/release.yml) needs pnpm to publish to npm.

`bun run verify` runs `bun check -b`, tests, and Biome in each workspace through Turborepo. It then lints the root configuration and checks the published agent skills and plugin manifests. `bun run check:fix` applies Biome fixes. Each package's and app's README covers its own development commands.

### Work on a library

The workspace and npm consumers use the same JavaScript and type declarations in each library's `dist` directory. Turborepo builds dependencies before it runs an app or its tests. Before running a workspace script directly, run `bun run tsc -b` from the repository root to build the libraries.

While editing a library, run `bun run tsc -b --watch` in a separate terminal to keep its consumers up to date.

### Run tests

`bun run test` and `bun run verify` run the Node.js and Workers suites through Turborepo. They also run the CAR, UnixFS, encryption, and filecoin-page suites in Chromium. Each of these four workspaces has `test:node` and `test:browser` scripts to run one environment at a time.

CI also runs the filecoin-page end-to-end tests. To run just those tests from the root, use `bun run turbo run test:e2e`. To run all Chromium suites and the end-to-end tests, use `bun run test:browser`.

For local changes, run [Vitest](https://vitest.dev/guide/cli.html#changed) directly from the root after the build. The [root config](vitest.config.ts) includes every project. The CLI contract tests need a current build, and the browser and end-to-end tests need Chromium.

```sh
bun run vitest run --changed       # Tests affected by uncommitted changes
bun run vitest run --sinceLastRun  # Tests with changed dependencies or a previous failure
```

`--sinceLastRun` runs each test file that has no local dependency record. Vitest 5.1.2 saves no such records for Browser Mode, so those files run every time. To skip Chromium and end-to-end tests, add `--project='!*browser*' --project='!*e2e*'`.

Both filters can miss changes to fixtures, generated files, or services accessed over HTTP. Run the full suites before you push.

You can also pass either flag through Turbo with `bun run test -- --changed` or `bun run test -- --sinceLastRun`. Turbo builds dependencies and caches each command separately from the full suite. A cache hit skips Vitest's selection step. Run Vitest directly to recheck the current Git diff or local dependency records.

## Contributing and releases

[CONTRIBUTING.md](.github/CONTRIBUTING.md) covers making a change, commit messages, pull requests, and how [release-please](https://github.com/googleapis/release-please) versions and releases the CLI, the three apps, and the plugin.
