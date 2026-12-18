# Changelog

## [0.7.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.6.2...filecoin-plugin-v0.7.0) (2026-12-18)


### Features

* **filecoin-plugin:** add filecoin-share-session skill ([8288611](https://github.com/filecoin-project/agents/commit/8288611c377f791b52fc247c200299834810e4c5))


### Bug Fixes

* **filecoin-plugin:** always name session uploads and warn before sharing ([171c1b3](https://github.com/filecoin-project/agents/commit/171c1b36fe93a43a98fcfbad9c94185b54a87d04))

## [0.6.2](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.6.1...filecoin-plugin-v0.6.2) (2026-12-16)


### Bug Fixes

* **filecoin-plugin:** guide agents through command discovery, approvals, and recovery ([db458b0](https://github.com/filecoin-project/agents/commit/db458b00fb821ef927480f25a4f20f2466a69bf6))
* **filecoin-plugin:** guide agents through uploads, file lookup, site checks, and deletion ([10cab44](https://github.com/filecoin-project/agents/commit/10cab44ac09760aaa77a9af9e5899ad011e33be1)), refs [#246](https://github.com/filecoin-project/agents/issues/246)
* **filecoin-plugin:** show how to find command safeguards with filecoin schema ([57ebdb2](https://github.com/filecoin-project/agents/commit/57ebdb21d79ac50c538621b5804c1342a255f547))

## [0.6.1](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.6.0...filecoin-plugin-v0.6.1) (2026-12-11)


### Bug Fixes

* **filecoin-plugin:** document --access-key-file in the filecoin skill ([13d3772](https://github.com/filecoin-project/agents/commit/13d377282958ad945a0db93850c08820f81a0983))

## [0.6.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.5.0...filecoin-plugin-v0.6.0) (2026-12-10)


### Features

* **filecoin-plugin:** say that filecoin get decrypts encrypted uploads and takes --no-decrypt ([c86f342](https://github.com/filecoin-project/agents/commit/c86f3423c3450d5320ffc426bfee8344003b8975))
* **filecoin-plugin:** teach filecoin grants ls, request, and import ([dcc9927](https://github.com/filecoin-project/agents/commit/dcc99271c52eff10be0e0e2a56c737679c1b8338))
* **filecoin-plugin:** teach filecoin share and #v1/ share links in filecoin get ([c271b06](https://github.com/filecoin-project/agents/commit/c271b0659a73688b8f121d1ad3812038ca548b63))
* **filecoin-plugin:** tell agents to report what a put adds to the cost ([f77649b](https://github.com/filecoin-project/agents/commit/f77649b9e4c7aec53e9a8367d6b11af4e78e2d9e))

## [0.5.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.4.0...filecoin-plugin-v0.5.0) (2026-12-06)


### Features

* **filecoin-cli:** get Grants in filecoin login and encrypt with put --encrypt ([#207](https://github.com/filecoin-project/agents/issues/207)) ([85d4e32](https://github.com/filecoin-project/agents/commit/85d4e3203489b78df8a281d65418c0fab8b31734))

## [0.4.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.3.1...filecoin-plugin-v0.4.0) (2026-12-02)


### Features

* **filecoin-cli:** return the logout revoke link as a next step and repeat it ([#187](https://github.com/filecoin-project/agents/issues/187)) ([5408106](https://github.com/filecoin-project/agents/commit/5408106a8fd38c708b755ba258cc2053e88778d2))


### Bug Fixes

* **filecoin-plugin:** run agent steps and ask before user decisions ([86a8c07](https://github.com/filecoin-project/agents/commit/86a8c071a326cd9635d838d4f2b74013a2b72078))

## [0.3.1](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.3.0...filecoin-plugin-v0.3.1) (2026-11-27)


### Bug Fixes

* **filecoin-app:** shorten the agent setup guide to five steps ([43c22ea](https://github.com/filecoin-project/agents/commit/43c22ea293350eb63366b49b8796d0b9fe3cdd1f))

## [0.3.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.2.0...filecoin-plugin-v0.3.0) (2026-10-20)


### ⚠ BREAKING CHANGES

* **filecoin-cli:** the default `FILECOIN_CONSOLE_URL` is https://pay.filecoin.cloud. New data sets carry `source: 'filecoin-cli'`, so data sets tagged `source: 'filecoin'` are no longer reused and the next `put` creates a new data set.
* **filecoin-plugin:** the plugin's MCP tools are renamed, for example from mcp__plugin_filecoin_filecoin-api__list_providers to mcp__plugin_filecoin_filecoin__list_providers in Claude Code, so permission rules that name the old tools must be updated.

### Features

* **filecoin-cli:** send login, funding, and revoke links to the Filecoin Pay console ([#45](https://github.com/filecoin-project/agents/issues/45)) ([83a330c](https://github.com/filecoin-project/agents/commit/83a330ce34d6fd816976ab79f52afdae26cd3a21))


### Bug Fixes

* **filecoin-plugin:** describe and categorize the plugin in marketplaces, and name the MCP server filecoin ([#46](https://github.com/filecoin-project/agents/issues/46)) ([74e3311](https://github.com/filecoin-project/agents/commit/74e331152eba3ea7bb94540add127a366b28e11b))

## [0.2.0](https://github.com/filecoin-project/agents/compare/filecoin-plugin-v0.1.1...filecoin-plugin-v0.2.0) (2026-10-14)


### ⚠ BREAKING CHANGES

* the npm package is `filecoin` and the command is `filecoin`. Environment variables are `FILECOIN_*` instead of `FIL_*`, the config and state folders are named `filecoin`, so existing users log in again. New data sets carry `source: 'filecoin'` and session keys the `filecoin` origin, so data sets tagged `fil` are no longer reused. The plugin installs as `filecoin@filecoin`, and trace attributes use the `filecoin.` prefix.

### Miscellaneous Chores

* rename fil to filecoin ([#15](https://github.com/filecoin-project/agents/issues/15)) ([29b1720](https://github.com/filecoin-project/agents/commit/29b1720acba53a49ec493398b22884a30511ce30))

## [0.1.1](https://github.com/hugomrdias/fil/compare/fil-plugin-v0.1.0...fil-plugin-v0.1.1) (2026-10-12)


### Bug Fixes

* **fil-cli:** keep a saved session key when fil login runs again ([#70](https://github.com/hugomrdias/fil/issues/70)) ([4a47104](https://github.com/hugomrdias/fil/commit/4a47104f9a94a1f678c1fb1d2b2472f42b62e9b2))

## 0.1.0 (2026-10-08)


### Features

* add the fil agent plugin for Claude Code, Codex, and Agent Plugins clients ([#60](https://github.com/hugomrdias/fil/issues/60)) ([0305871](https://github.com/hugomrdias/fil/commit/0305871530a9639d0bf6d488b19d3c5e69538e89)), closes [#59](https://github.com/hugomrdias/fil/issues/59)


### Bug Fixes

* format plugin manifests the way release-please writes them ([#61](https://github.com/hugomrdias/fil/issues/61)) ([67cc213](https://github.com/hugomrdias/fil/commit/67cc2130106fd481368e0c557666eb5e322dcb6a))
