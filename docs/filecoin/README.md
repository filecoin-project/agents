# Filecoin for Agents

Agents can use the `filecoin` CLI to store, retrieve, verify, and share files and folders on Filecoin. The wallet owner approves a session key and funds storage. The agent can then act within those permissions without holding the owner's wallet key.

The CLI, web app, and API support Calibration and mainnet. The CLI defaults to the Calibration test network.

## What the project includes

| Part                                                    | Role                                                                                                                        | Entry point                                                                                                                                                                                     |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [CLI](../../packages/filecoin-cli/README.md)            | Store files and folders, verify downloads, share encrypted uploads, schedule removals, and resume interrupted operations.   | `filecoin` from [npm](https://www.npmjs.com/package/filecoin) or the standalone installers ([macOS and Linux](https://api.filecoin.io/install), [Windows](https://api.filecoin.io/install.ps1)) |
| [Agent plugin](../../plugins/filecoin/README.md)        | Install the [agent skills](../../plugins/filecoin/skills) and connect to the hosted MCP server.                             | `npx plugins add filecoin-project/agents`                                                                                                                                                       |
| [REST API](../../apps/filecoin-api/README.md)           | Read indexed providers, data sets, pieces, payment rails, and session keys. Resolve retrieval links.                        | [api.filecoin.io/docs](https://api.filecoin.io/docs)                                                                                                                                            |
| [MCP server](../../apps/filecoin-api/src/mcp/server.ts) | Expose the same indexed data as read-only tools and search the Filecoin docs.                                               | [mcp.filecoin.io](https://mcp.filecoin.io)                                                                                                                                                      |
| [Web app](../../apps/filecoin-app/README.md)            | Serve the agent guides and explorer. Let wallet owners manage funds, session keys, data sets, and uploads in the dashboard. | [poc.filecoin.cloud](https://poc.filecoin.cloud)                                                                                                                                                |
| [Browser gateway](../../apps/filecoin-page/README.md)   | Verify and display files, folders, and websites. Open DNSLink names and encrypted share links.                              | [filecoin.page](https://filecoin.page)                                                                                                                                                          |

## How the parts connect

```mermaid
flowchart LR
  owner([Wallet owner]) --> console[Filecoin Pay console]
  console -- approvals and deposits --> chain[(Filecoin chain)]
  agent([Agent]) --> cli[filecoin CLI]
  cli -- session key signs requests --> providers[Storage providers]
  providers -- storage transactions --> chain
  cli -- account and commit checks --> chain
  cli --- local[(Local config and SQLite)]
  agent -- read-only MCP tools --> api[filecoin-api]
  cli -- lookups and retrieval links --> api
  api -- Hyperdrive --> db[(Postgres)]
  indexer[FilOzone indexer] -- reads --> chain
  indexer -- writes --> db
  browser([Browser]) --> app[filecoin-app]
  app -- explorer queries --> api
  app -- wallet transactions --> chain
  app -- uploads --> providers
  browser --> gateway[filecoin.page]
  gateway -- retrieves and verifies content --> providers
```

**Approval.** On first use, `filecoin login` generates a local session key and by default directs the owner to the [Filecoin Pay console](https://pay.filecoin.cloud/console). The setup link carries the session address and requested permissions. With `login --encrypt`, the link also carries public parameters for a Keysmith Grant. Set `FILECOIN_CONSOLE_URL=https://poc.filecoin.cloud` to open CLI links in the [web app](../../apps/filecoin-app/README.md#setup-links). Browser agents can also prepare a request there. The owner reviews and signs each request.

**Storage.** The CLI signs requests with the session key. Curio providers submit the transactions. The CLI saves checkpoints in SQLite so `operations resume` can check which transactions succeeded before retrying. The dashboard can sign storage requests with the connected wallet or a browser session key that has the required permission.

**Lookups.** The [FilOzone indexer](https://github.com/FilOzone/indexer) writes chain data to a Postgres database for each network. filecoin-api reads the `ozone` schema through Hyperdrive. The CLI and explorer use the same [typed REST client](../../packages/filecoin-api-client/README.md). The MCP server runs in the API Worker and uses the same queries as the REST routes.

**Retrieval.** A PieceCID identifies the stored bytes. When a piece holds a content-addressed archive (CAR), the root CID identifies the UnixFS file or folder inside it. The CLI can download a local resource directly from its provider. For other CIDs, [`/get/{cid}`](retrieval.md) redirects the client to a provider. Browser links for roots go to filecoin.page. The provider serves the bytes in either case.

## How agents find and use Filecoin for Agents

| Agent environment               | How to connect                                                                                                                                 | What the agent can do                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Local shell                     | Install the plugin or the [skill alone](https://poc.filecoin.cloud/agents/skills).                                                             | Run the CLI and keep sessions, local refs, and operation checkpoints across runs.  |
| Temporary cloud sandbox         | Follow the [cloud agent guide](https://poc.filecoin.cloud/agents.md#cloud-agents). Supply credentials through the environment's secret store.  | Run the CLI. Keep CIDs for retrieval after the sandbox disappears.                 |
| Browser with a connected wallet | Open the [web app](https://poc.filecoin.cloud). Use [WebMCP](../../apps/filecoin-app/README.md#webmcp) where available or follow a setup link. | Read account and storage data and prepare a request for the owner to approve.      |
| Chat app with remote tools      | Add `https://mcp.filecoin.io` as a connector or use `npx add-mcp https://mcp.filecoin.io`.                                                     | Query public data and search docs. Storage and deletion require another interface. |

The site's [`llms.txt`](https://poc.filecoin.cloud/llms.txt) indexes the guides. The [setup guide](https://poc.filecoin.cloud/agents/setup.md) lists installation commands. The skill uses `filecoin` on `PATH` or falls back to `npx -y filecoin`.

For the installed version's flags, errors, and output fields, use `filecoin <command> --help` and `filecoin schema <command>`. The [OpenAPI document](https://api.filecoin.io/openapi.json) describes REST routes. MCP clients discover tool schemas through `tools/list`.

## Related documents

| Topic                 | Where to look                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CLI design            | [CLI architecture](architecture.md) covers login, storage operations, local state, and recovery.                                                                                                                                     |
| Data and verification | [Retrieval](retrieval.md) explains provider selection and caching. [Browser gateway design](filecoin-page.md) covers verification, rendering, and decryption.                                                                        |
| Encrypted uploads     | [Encryption with FEE and Keysmith](encryption.md) explains the envelope format, Grants, and share links.                                                                                                                             |
| Agent discovery       | [Agent discovery](agent-discovery.md) lists the files and protocols each host supports. The reviews of [docs.filecoin.io](filecoin-docs-agent-support.md) and [filecoin.io](filecoin-io-agent-support.md) cover gaps on those sites. |
| Operations            | [Deployments and domains](deployments.md) maps hostnames to Workers. The [release guide](../../.github/CONTRIBUTING.md#release) covers versioning and distribution.                                                                  |

## Assumptions behind the proof of concept

- **The owner delegates storage.** The owner funds Filecoin Pay and approves Warm Storage. The CLI requests `createDataSet`, `addPieces`, and `schedulePieceRemovals` by default. Termination requires separate permission.
- **An upload fits in one piece.** A raw file or complete CAR, including any encryption overhead, must fit between 1 byte and 63.5 GiB. The CLI packs files and folders as CARs by default. `--raw` stores a file's exact bytes.
- **The input stays stable.** Pause writes or upload a snapshot if files can change during `put`. The [encrypted upload checks](encryption.md#how-put---encrypt-stages-an-upload) can miss writes after the CLI finishes checking a file.
- **Uploads are public by default.** With `put --encrypt`, anyone can fetch the ciphertext, but reading the contents requires a key. The Pay console and the web app issue format 2 Grants that let the CLI encrypt and decrypt with [`@filecoin-project/encryption`](../../packages/encryption/README.md). A share link grants access to one upload. A restricted link requires a separate Access key. Neither kind of link supports revocation.
- **Prototype site.** We test discovery, setup, and wallet workflows on poc.filecoin.cloud before proposing changes to the main Filecoin sites.

## Compromises in the proof of concept

### CLI

- **Keys and refs are local.** The CLI stores the session key in `config.json` with mode `0600` and resources in SQLite. `logout` deletes the local key. The owner must use the revoke link to invalidate it on chain. `ls` can find pieces stored elsewhere, but only locally known copies have a `resourceRef`.
- **The CLI requests two copies.** A second provider pulls the piece from the first. If no second provider succeeds and no commit is outstanding, `put` can finish with one copy and a warning. [Resuming an upload](architecture.md#resume) after the provider stores a CAR no longer requires the source. A raw upload still needs the file to recompute its PieceCID.
- **New data sets cost extra.** Matching depends on data set metadata. Raw, plain CAR, and encrypted uploads can each create new data sets without another prompt. `status` checks one new data set. Use `put --dry-run` for the [cost of the selected copies](architecture.md#what-a-put-costs).
- **Retrieval has two delays.** The API index can lag a commit, and Curio needs time to serve a new root over `/ipfs`. Early piece links carry a provider hint. If `get <ref>` reports a pending index, `get <pieceCid>` can fetch the stored CAR directly. Encrypted pieces decrypt by default. `--no-decrypt` keeps the CAR.
- **Removal can cross data sets.** Deleting by CID can schedule every matching copy the wallet pays for, including copies created by other tools. `--provider` narrows the selection. `--dry-run` lists the copies. Local tracking ends at `removal_pending` when the last copy is scheduled.

### REST API and MCP server

The public interfaces require no credentials and cannot sign, store files, or delete them. The Worker sets separate limits of 120 requests per minute per IP for the API and MCP. Server-rendered explorer requests share the Worker's IP. [`/health`](https://api.filecoin.io/health) reports indexer progress.

- **Data freshness.** The API serves indexed state. When a provider lookup misses the cache and has no hint, the API queries the indexer and the InterPlanetary Network Indexer (IPNI) in parallel. It prefers a match from its own index. A redirect can lead to a provider outside Warm Storage. The client must verify the bytes against the CID.
- **Docs search.** `search_docs` calls GitBook's `searchDocumentation` tool for docs.filecoin.io. Results stay fresh for an hour. Later requests can return cached results for up to 24 hours while the Worker refreshes them.
- **Compatibility.** Older clients still use [unversioned aliases](../../apps/filecoin-api/README.md#versioning-and-deprecation) for `/v1` data routes. The MCP endpoint accepts stateless Streamable HTTP at both `https://mcp.filecoin.io` and `https://api.filecoin.io/mcp`.

### App

- **Browser state.** The dashboard keeps session keys in `localStorage` by chain and wallet. Scripts on the same origin can read them. The dashboard uploads files to one data set, one piece per file. The selected signer can terminate a data set if it has `terminateService` permission.
- **Page formats.** The site serves the landing page and guides as HTML and Markdown. Explorer detail pages can include data in the initial HTML. Lists fetch rows in the browser. The dashboard runs only in the browser.
- **Browser verification.** For a root CID, the gateway verifies each UnixFS block. For a PieceCID v2, it verifies the entire piece before displaying it. It uses filecoin-api to locate copies and look up group key commitments for owner decryption. A raw file's direct provider link bypasses the gateway.

### Project

The [plugin skills directory](../../plugins/filecoin/skills) is the source for the CLI's bundled copy and the site's [skills index](https://poc.filecoin.cloud/.well-known/agent-skills/index.json). The plugin, CLI, and site can ship different versions. Site guides are edited separately and can drift from installed commands.

The API's [OpenAPI document](../../apps/filecoin-api/openapi.json) defines the [client types](../../packages/filecoin-api-client/README.md#how-the-types-stay-current). `bun run verify` detects stale API schemas and client types, and verifies that the two plugin manifests agree.

The four libraries export the same files from `dist` in the workspace and on npm. From the repository root, `bun run tsc -b` follows the [project references](../../tsconfig.json) and emits JavaScript and type declarations in dependency order.

`bun run typecheck` runs `bun check -b` in each workspace with `@types/bun`, which includes Node.js types. The library builds exclude both sets of types.

Bun builds the npm CLI for Node.js and compiles the standalone executables. The [release workflow](../../.github/workflows/release.yml) uses `pnpm publish --provenance` for npm. It uploads standalone binaries before it updates the [installer and updater manifest](https://api.filecoin.io/latest.json).

## Open questions

- Should MCP support uploads and deletion through an authenticated remote service or a local server that wraps the CLI? How would a remote service receive files?
- What spending limits and key storage do agents need before we recommend mainnet?
- Who operates the indexer, and what availability can we promise?
- Should the first release include mutable names, custom domains, [restricted access to ciphertext](https://github.com/filecoin-project/agents/issues/221), or uploads split across pieces?

## Follow-up work

### Agents and discovery

- Apply the Filecoin for Agents brand to the site.
- Have Claude and ChatGPT store a file and a folder, share working links, and resume an interrupted put. Check for duplicate paid operations.
- Test the plugin in the Claude and ChatGPT desktop apps. Submit it to both plugin directories and register the MCP connector with Anthropic and OpenAI.
- Publish `io.filecoin/mcp` to the [MCP registry](https://github.com/filecoin-project/agents/issues/75) on release. The site already serves the API catalog and `integrations.json`. Complete the [integrations.sh listing](https://github.com/filecoin-project/agents/issues/10) and verify that `npx add-mcp find filecoin` finds the server.
- Review [foc-observer](https://github.com/FilOzone/foc-observer) and merge its tools into filecoin-api's MCP server.

### Storage and recovery

- Let `get <ref>` fall back to `/public/<pieceCid>` before Curio indexes a root. Account for the response content type and older CARs that put the root last.
- Add a second copy to dashboard uploads. Once providers replicate pieces themselves, remove the [CLI's second-copy logic](architecture.md#second-copy).
- Speed up [`status` account reads](https://github.com/filecoin-project/agents/issues/66) through filecoin-api with a chain fallback. Align [funding readiness](https://github.com/filecoin-project/agents/issues/244) with the default two-copy put.
- Store CLI session keys in the OS keychain. Track removals until the provider deletes the piece. Extend `inspect --check` beyond the piece URL to each file in a folder.
- [Distribute the CLI through Homebrew and sign macOS binaries](https://github.com/filecoin-project/agents/issues/259).

### Web app and infrastructure

- Render explorer lists on the server and [serve explorer pages as Markdown](https://github.com/filecoin-project/agents/issues/123).
- **Browser verification.** Add a WebMCP tool to check a file against its PieceCID. Support folder uploads in the dashboard.
- Move the remaining [local hooks](../../apps/filecoin-app/src/hooks-synapse/README.md#synapse-react-gaps-that-remain) into synapse-react.
- Evaluate moving the indexer databases closer to the [Hyperdrive connection pool in Frankfurt](../../apps/filecoin-api/README.md#placement).
- Retire the old `fil-api` and `fil-app` Workers and their `hugomrdias.dev` domains in the personal Cloudflare account. Older clients may still use them.
