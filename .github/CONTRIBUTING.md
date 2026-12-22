# Contributing to Filecoin for Agents

This guide covers how to set up the repository, make a change, open a pull request, and release the packages, apps, and plugin. The [root README](../README.md) describes what each one does.

## Set up

Install Bun 1.5.0 and Node.js 24 or newer. CI uses Node.js 26 for Vitest and the Cloudflare CLI. Run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run playwright install chromium
bun run build
bun run verify
```

Each app's README covers its own development commands and the `.env` file it reads: [filecoin-api](../apps/filecoin-api/README.md), [filecoin-app](../apps/filecoin-app/README.md), the [filecoin CLI](../packages/filecoin-cli/README.md), and the [API client](../packages/filecoin-api-client/README.md). The [plugin README](../plugins/filecoin/README.md) covers the agent skills and `claude plugin validate`.

## Make a change

[AGENTS.md](../AGENTS.md) holds the repository rules for coding agents, and they apply to people too:

- Add a short JSDoc description for every new type, class, function, or method, with links to relevant references.
- Keep [docs/filecoin/README.md](../docs/filecoin/README.md) and [docs/filecoin/architecture.md](../docs/filecoin/architecture.md) current in the same change as the code, including the open questions a change answers and the follow-ups it completes.
- Before changing `apps/filecoin-api`, `apps/filecoin-app`, or `apps/filecoin-page` server code, `cloudflare.config.ts`, or Cloudflare resources, read the Cloudflare [Workers best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/) and [Cloudflare CLI](https://developers.cloudflare.com/cf/) docs. Agents load `workers-best-practices` as a skill.
- Edit the published agent skills only in `plugins/filecoin/skills/`. The CLI build, filecoin-app's build, and `npx skills add` all read that directory.

Before you push, run the [test suites](../README.md#run-tests) and checks that CI runs.

```sh
bun run verify
bun run turbo run test:e2e
```

`bun run verify` runs `bun check -b`, tests, and Biome in each workspace through Turborepo. It then lints the root configuration and checks the published agent skills and plugin manifests. `bun run check:fix` applies Biome fixes. Also run `bun run build` when you change package exports or compilation settings.

Never edit a `CHANGELOG.md`, a `version` field, a plugin manifest's `version`, or `.github/release-please-manifest.json` by hand. release-please owns them, as [Release](#release) describes.

## Write commit messages and pull request titles

Use [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<optional scope>): <concise imperative description>`, such as `fix(filecoin-cli): keep a saved session key when filecoin login runs again`.

Pull requests merge by rebase or squash, never by merge commit. Prefer **Rebase and merge**: it keeps each commit, so each commit's message must follow the format, and release-please files each commit under only the components its own files change. A squash merge folds every commit into one under the pull request title, so the title must follow the format, and that one commit lands in the release of every component the pull request touches.

release-please reads these messages to pick each release's version and write its changelog. The type decides both:

| Type                                                        | Changelog section        | Triggers a release               |
| ----------------------------------------------------------- | ------------------------ | -------------------------------- |
| `feat`                                                      | Features                 | Yes, a minor version below 1.0.0 |
| `fix`                                                       | Bug Fixes                | Yes, a patch version             |
| `perf`                                                      | Performance Improvements | Yes, a patch version             |
| `revert`                                                    | Reverts                  | Yes, a patch version             |
| `deps`                                                      | Dependencies             | Yes, a patch version             |
| `docs`, `style`, `chore`, `refactor`, `test`, `build`, `ci` | Hidden                   | No                               |

- **Breaking changes.** Add `!` after the type or scope, such as `feat(filecoin-cli)!: rename the put command`, and describe the change and the migration in a `BREAKING CHANGE:` footer. The footer text goes into the changelog. Below 1.0.0, a breaking change bumps the minor version. A breaking change triggers a release even with a hidden type.
- **One component per commit.** Keep each commit to the files of one component, and scope it with that component: `filecoin-cli`, `filecoin-api-client`, `encryption`, `car`, `unixfs`, `filecoin-api`, `filecoin-app`, `filecoin-page`, or `filecoin-plugin`. [`release-please-config.json`](release-please-config.json) maps each directory to its component. Split a change that spans components into one commit for each. A commit that touches only root files takes no scope. The scope only labels the changelog entry. release-please decides which components a commit releases from the files it changes, not from its scope.
- **Shipped text.** Pick the type by what users get, not by the file extension. The skills in `plugins/filecoin/skills/` are what the plugin ships, so a skill change is `feat` when it teaches agents something new and `fix` when it corrects or clarifies what agents do. Keep `docs` for text that changes no behavior, such as a README. A `docs` commit gets no version and no changelog entry, so a skill change typed `docs` stays unreleased until the next `feat` or `fix` to the plugin. Until then, Claude Code keeps installed plugins on the old skill, because it updates a plugin only when the version changes.
- **Root-only changes.** A commit that touches only files outside `packages/`, `apps/`, and `plugins/`, such as `.github/`, `scripts/`, or `docs/`, releases nothing. A change to `bun.lock` alone releases nothing either. A change to `packages/filecoin-api-client` releases the client and also redeploys filecoin-app, which bundles it. A change to `packages/unixfs` releases `@filecoin-project/unixfs` and redeploys filecoin-page, which bundles it, but does not release `packages/encryption` (which depends on `@filecoin-project/unixfs` with a caret range) or `filecoin-cli` (which bundles it at CLI release time).

## Open a pull request

1. Branch from `main` and push your branch.
2. Open a pull request against `main` with a Conventional Commits title. Describe what changed and why, and link any issue it closes.
3. The [CI workflow](workflows/ci.yml) builds the workspace and runs the checks and end-to-end tests.
4. A pull request that changes `apps/filecoin-api` or `apps/filecoin-app` gets a Cloudflare preview deployment, and a comment links to it. Fork pull requests have no access to the Cloudflare secret, so they get no preview. Closing the pull request deletes the preview.
5. After approval, rebase-merge the pull request, or squash-merge it when its commits belong together as one. Pushing to `main` deploys filecoin-api or filecoin-app to production when the merged change touches that app or the root workspace files, such as `bun.lock`.

## Release

[release-please](https://github.com/googleapis/release-please) versions each component from the Conventional Commits on `main`. [`release-please-config.json`](release-please-config.json) lists the components, and [`release-please-manifest.json`](release-please-manifest.json) holds their current versions:

| Component             | Directory                      | Tag                              | Released to                                                 |
| --------------------- | ------------------------------ | -------------------------------- | ----------------------------------------------------------- |
| `filecoin-cli`        | `packages/filecoin-cli`        | `filecoin-cli-v<version>`        | npm as `filecoin`, and a GitHub release                     |
| `filecoin-api-client` | `packages/filecoin-api-client` | `filecoin-api-client-v<version>` | npm as `@filecoin-project/api-client`, and a GitHub release |
| `encryption`          | `packages/encryption`          | `encryption-v<version>`          | npm as `@filecoin-project/encryption`, and a GitHub release |
| `car`                 | `packages/car`                 | `car-v<version>`                 | npm as `@filecoin-project/car`, and a GitHub release        |
| `unixfs`              | `packages/unixfs`              | `unixfs-v<version>`              | npm as `@filecoin-project/unixfs`, and a GitHub release     |
| `filecoin-api`        | `apps/filecoin-api`            | `filecoin-api-v<version>`        | A GitHub release                                            |
| `filecoin-app`        | `apps/filecoin-app`            | `filecoin-app-v<version>`        | A GitHub release                                            |
| `filecoin-page`       | `apps/filecoin-page`           | `filecoin-page-v<version>`       | A GitHub release                                            |
| `filecoin-plugin`     | `plugins/filecoin`             | `filecoin-plugin-v<version>`     | A GitHub release, and the marketplaces serve it from `main` |

### How a release happens

1. On each push to `main`, the [Release workflow](workflows/release.yml) opens or updates one release pull request for each component that a releasable commit touched since its last release. Each pull request bumps that component's version and updates its `CHANGELOG.md`. For the plugin, it also writes the version into `plugin.json` and `.claude-plugin/plugin.json`.
2. `always-update` rebuilds every open release pull request from `main` on each push, even when its changelog is unchanged, so its checks and previews always test the current code.
3. Merging a release pull request tags the release as `<component>-v<version>` and creates its GitHub release. A change that spans components, such as a rename, is released once each of their release pull requests merges.
4. Only the publish job needs pnpm. It generates `pnpm-workspace.yaml` from the workspace list and catalog in the root `package.json`. Then `pnpm publish --provenance` replaces `workspace:` and `catalog:` specifiers with versions and publishes each released package to npm. The apps are private, so they get a version, a changelog, and a GitHub release, but are never published. Their own workflows deploy them on every push to `main`, not on release.

The first release of each component was 0.1.0, because `initial-version` overrides release-please's default of 1.0.0.

### Ship a release

1. Open the release pull request for the component, titled like `chore(main): release filecoin-cli 0.6.0`.
2. Read the changelog in its diff. Fix any wrong entry at its source, as the next section describes, instead of editing the pull request.
3. Wait for its checks to pass, then squash-merge it. When one published package depends on another workspace package (such as `@filecoin-project/car` depending on `@filecoin-project/unixfs`, or `@filecoin-project/encryption` depending on both), release and publish the dependencies first.
4. Check that the Release workflow tagged the release, created the GitHub release, and, for an npm package, published the version to npm: [`filecoin`](https://www.npmjs.com/package/filecoin), [`@filecoin-project/api-client`](https://www.npmjs.com/package/@filecoin-project/api-client), [`@filecoin-project/encryption`](https://www.npmjs.com/package/@filecoin-project/encryption), [`@filecoin-project/car`](https://www.npmjs.com/package/@filecoin-project/car), or [`@filecoin-project/unixfs`](https://www.npmjs.com/package/@filecoin-project/unixfs).

Leave a release pull request open to batch more changes into that release. Each push to `main` updates it.

### Correct a release

- **Fix a merged commit message.** Edit the description of the merged pull request and add the corrected message between override markers. On the next push to `main`, release-please rebuilds the changelog from it:

  ```text
  BEGIN_COMMIT_OVERRIDE
  fix(filecoin-cli): keep a saved session key when filecoin login runs again
  END_COMMIT_OVERRIDE
  ```

  Put several messages between the markers, one per line, to split one squashed pull request into several changelog entries.

- **Choose a version.** Add a `Release-As: <version>` footer to a commit that touches the component, such as `chore(filecoin-cli): release 1.0.0` with the footer `Release-As: 1.0.0`.

- **Rerun a failed publish.** Rerun the failed jobs of the Release workflow run. `pnpm publish` skips versions already on npm, so a rerun is safe. A rerun checks out the same commit, so it fails again if that commit is broken, such as a `package.json` that doesn't match `bun.lock`.

- **Publish a release from main.** If a rerun can't fix a failed publish, fix the problem on `main`. Then open the [Release workflow](https://github.com/filecoin-project/agents/actions/workflows/release.yml), click **Run workflow** on `main`, and pick the package directory. The run skips release-please and publishes that package's version on `main` with provenance. Run it only while the version on `main` is the release that failed, because the npm version then includes every change on `main` since the tag. The publish job skips runs from any other branch.

### Add a component

1. Add its directory to `packages` in [`release-please-config.json`](release-please-config.json) with a `component` name, and add `extra-files` for any other file that carries the version.
2. Add its directory and current version to [`release-please-manifest.json`](release-please-manifest.json).
3. For a new npm package, publish it once by hand, then add a trusted publisher for it on npmjs.com, as the next section describes. npm configures a trusted publisher only for a package that exists. Publish a new dependency package (such as `@filecoin-project/unixfs`) before releasing any package that depends on it at runtime (such as `@filecoin-project/encryption`).

### Publishing credentials

The workflow publishes through [npm trusted publishing](https://docs.npmjs.com/trusted-publishers), so the repository holds no npm token. `filecoin` and `@filecoin-project/api-client` each have a trusted publisher on npmjs.com for the `filecoin-project/agents` repository and the `release.yml` workflow. `@filecoin-project/encryption` and `@filecoin-project/unixfs` each need one after their first publish by hand, as [Add a component](#add-a-component) describes.

The publish job runs in the `npm` GitHub environment, which GitHub creates on the first run. Naming `npm` as the trusted publisher's optional environment limits publishing to that job, and the environment's protection rules can later require a reviewer or the `main` branch.

Pull requests that `GITHUB_TOKEN` opens do not trigger CI. To run CI and previews on release pull requests, set a `FILOZZY_RELEASE_PLEASE_PAT` secret with a token that can open pull requests.
