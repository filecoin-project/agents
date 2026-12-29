# Changelog

## [0.11.3](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.11.2...filecoin-api-v0.11.3) (2026-12-29)


### Bug Fixes

* **filecoin-api:** map exhausted database connectivity errors to 503 ([aebf17f](https://github.com/filecoin-project/agents/commit/aebf17f6370a49e83aa4c0f091bf3cc54a387b2c))
* **filecoin-api:** match Hyperdrive pool and origin connect errors as 503 ([481a4be](https://github.com/filecoin-project/agents/commit/481a4bec539c58e020ae7e0d0b9cf7e25dce7c56))
* **filecoin-api:** raise IPNI lookup timeout to 5 seconds ([e5f8c52](https://github.com/filecoin-project/agents/commit/e5f8c52b18a8a424505920c54d6eaa29ef91b8b5))
* **filecoin-api:** reject IP literals in IPNI origins and adopt iso-web/lru and iso-base ([93fbcea](https://github.com/filecoin-project/agents/commit/93fbcea2a36edab3294f48efd279dd9769a1abbc))


### Dependencies

* **filecoin-api:** update minor and patch dependencies ([bcff5fd](https://github.com/filecoin-project/agents/commit/bcff5fd6caf92fcb07d9d276cce1794dc08c3ed8))
* update workspace dependencies, pnpm, Node.js, and hono 5 ([#336](https://github.com/filecoin-project/agents/issues/336)) ([f90f1e9](https://github.com/filecoin-project/agents/commit/f90f1e95222c98c9dc0aaa4ed11fcaff24ba1d2f))

## [0.11.2](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.11.1...filecoin-api-v0.11.2) (2026-12-17)


### Bug Fixes

* **filecoin-api:** disable tools.listChanged on stateless MCP server ([#308](https://github.com/filecoin-project/agents/issues/308)) ([575d929](https://github.com/filecoin-project/agents/commit/575d929b0ae889b1a44d6f9cee9d853a028fbd2f))
* **filecoin-api:** retry read queries once on dropped database connections ([#304](https://github.com/filecoin-project/agents/issues/304)) ([58b0f1d](https://github.com/filecoin-project/agents/commit/58b0f1d684e5b6a3529d4c5ad37a73c210bf83fd))

## [0.11.1](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.11.0...filecoin-api-v0.11.1) (2026-12-16)


### Performance Improvements

* **filecoin-api:** inline literal removed predicates in piece queries ([#296](https://github.com/filecoin-project/agents/issues/296)) ([17647f7](https://github.com/filecoin-project/agents/commit/17647f70f38c83ed6639eea16a087328c57ae869)), refs [#290](https://github.com/filecoin-project/agents/issues/290)

## [0.11.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.10.1...filecoin-api-v0.11.0) (2026-12-15)


### Features

* **filecoin-api:** add Windows PowerShell CLI installer at /install.ps1 ([36bbdbf](https://github.com/filecoin-project/agents/commit/36bbdbf0ea9097ee9a1b7f4b090a313abe569370))
* **filecoin-api:** expose provider payee and filter providers by address ([4b5a77e](https://github.com/filecoin-project/agents/commit/4b5a77ea83e03439531ae44b50f5621156b54033))

## [0.10.1](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.10.0...filecoin-api-v0.10.1) (2026-12-15)


### Performance Improvements

* **filecoin-api:** cache static responses and cut per-request MCP overhead ([#295](https://github.com/filecoin-project/agents/issues/295)) ([409ea2b](https://github.com/filecoin-project/agents/commit/409ea2bbd1233c2a7b873ec9382473338033a968)), refs [#289](https://github.com/filecoin-project/agents/issues/289)
* **filecoin-api:** minify the Worker bundle and drop synapse-core and viem ([#293](https://github.com/filecoin-project/agents/issues/293)) ([09b0492](https://github.com/filecoin-project/agents/commit/09b0492ea8f44cdc35558cad76bada1177239016)), refs [#286](https://github.com/filecoin-project/agents/issues/286)
* **filecoin-api:** optimize Postgres client setup and SQL queries ([#291](https://github.com/filecoin-project/agents/issues/291)) ([9684a2e](https://github.com/filecoin-project/agents/commit/9684a2e7a137c51c28e755c46bff1949d785d326)), refs [#287](https://github.com/filecoin-project/agents/issues/287)
* **filecoin-api:** unify cache keys across hostnames and simplify retrieval lookups ([#294](https://github.com/filecoin-project/agents/issues/294)) ([c18e6cb](https://github.com/filecoin-project/agents/commit/c18e6cb118d6c139bdb8d456ea8f31d82a6c4578))

## [0.10.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.9.0...filecoin-api-v0.10.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **filecoin-api:** The default `limit` for list endpoints and MCP list tools changed from 50 to 20. Callers that expect 50 rows per page must pass `limit=50` explicitly.

### Features

* **filecoin-api:** lower default page size to 20 and raise MCP rate limit ([8f64ad0](https://github.com/filecoin-project/agents/commit/8f64ad090c1e3d01578ab8a76c9dece242b58d56)), closes [#249](https://github.com/filecoin-project/agents/issues/249)
* **filecoin-api:** serve CLI install.sh and cached latest.json manifest ([e0a4995](https://github.com/filecoin-project/agents/commit/e0a4995b6d031f081c30826dff0f59c47177d06d))


### Dependencies

* **filecoin-api:** replace multiformats with @filecoin-project/unixfs ([c3c0b9d](https://github.com/filecoin-project/agents/commit/c3c0b9de610d21022adf2b18b37e02f195b4a689))

## [0.9.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.8.0...filecoin-api-v0.9.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **filecoin-api:** v1 responses and query parameters change in place. Rename `cid` to `pieceCid`, `rawSize` (string) to `size` (number), `owner` to `payer`, `identity` to `rootAddress`, `signer` to `sessionAddress`, `expiry` to `expiresAt` (ISO or null), and `lockupFixed` to `fixedLockup`. Read rail and settlement amounts as token units unless `decimals` is null, and read times as ISO 8601 strings. Send camelCase filters: `providerId`, `withCdn`, `pieceCid`, `rootCid`, `payer`, `rootAddress`, `sessionAddress`.

### Features

* **filecoin-api:** align field names and units across REST and MCP ([de921bb](https://github.com/filecoin-project/agents/commit/de921bb387e197fd0fac77465db8a84b8cf5ec23))
* **filecoin-api:** redirect browser retrieval links to filecoin.page ([4817bf8](https://github.com/filecoin-project/agents/commit/4817bf80ec71789c4f4379289efc69d4cd764b21))


### Bug Fixes

* **filecoin-api:** keep null session key expiries for revoked keys only ([0e06551](https://github.com/filecoin-project/agents/commit/0e06551b7d699afbb8acac9fcc96178e930a2e77))
* **filecoin-api:** redirect Warm Storage PieceCIDs to /public/{cid} ([38940a8](https://github.com/filecoin-project/agents/commit/38940a8db50c2bf67d67e2c2c9ca43a0fc72476e)), closes [#199](https://github.com/filecoin-project/agents/issues/199)


### Dependencies

* **filecoin-api:** update @modelcontextprotocol/server and vite ([0993988](https://github.com/filecoin-project/agents/commit/0993988f8c20ddae6d00e9b86f55dd3e433b1f43))
* **filecoin-api:** update minor and patch dependencies ([317b3b6](https://github.com/filecoin-project/agents/commit/317b3b6998866ec0e6c0d609d4686bcb72fe22ff))
* **filecoin-api:** update postgres to 4.3.0 ([139b39b](https://github.com/filecoin-project/agents/commit/139b39b1457b442bc0971d82bc4300e2bfbd9001))

## [0.8.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.7.2...filecoin-api-v0.8.0) (2026-11-25)


### Features

* **filecoin-api:** serve the data routes under /v1 and state a deprecation policy ([fdc7f4c](https://github.com/filecoin-project/agents/commit/fdc7f4c148214efeb22ffafa4a1cb1a534d70f82))


### Bug Fixes

* **filecoin-api:** link the server card to the MCP page ([eaf98c2](https://github.com/filecoin-project/agents/commit/eaf98c28272d728cb9e7e5e8e6ee11b21b21adfc))

## [0.7.2](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.7.1...filecoin-api-v0.7.2) (2026-11-17)


### Dependencies

* update nine patch and minor dependencies ([#148](https://github.com/filecoin-project/agents/issues/148)) ([86d08b9](https://github.com/filecoin-project/agents/commit/86d08b980ce36a79dee19de2df901af1dcf598a0))

## [0.7.1](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.7.0...filecoin-api-v0.7.1) (2026-11-17)


### Bug Fixes

* stop publishing tsconfig.tsbuildinfo in npm packages ([#143](https://github.com/filecoin-project/agents/issues/143)) ([7147ac7](https://github.com/filecoin-project/agents/commit/7147ac7db30db032ce97992520d0919807af3847))

## [0.7.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.6.0...filecoin-api-v0.7.0) (2026-11-17)


### Features

* **filecoin-api:** add MCP server icons and a service-desc link ([158b2e0](https://github.com/filecoin-project/agents/commit/158b2e074535b60259f17d93b2e5ec16d6f82e52))
* **filecoin-api:** filter pieces by IPFS root CID ([09d720b](https://github.com/filecoin-project/agents/commit/09d720b544e39d56c42e3967e007a8aaeb8a6037))


### Dependencies

* **filecoin-api:** take zod from the catalog ([19e980a](https://github.com/filecoin-project/agents/commit/19e980a2d8e2a32f654060b825c767cde5f90ae7))
* **filecoin-api:** update dependencies, vitest 5, and postgres 4 ([4db0646](https://github.com/filecoin-project/agents/commit/4db0646a66f4b2c553d3ab79095eec338c96fa2a))

## [0.6.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.5.0...filecoin-api-v0.6.0) (2026-11-10)


### Features

* **filecoin-api:** resolve /get misses through IPNI ([e3bd470](https://github.com/filecoin-project/agents/commit/e3bd470b72c1a9e5a51a89bffe51c8a0ddaccb74))

## [0.5.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.4.1...filecoin-api-v0.5.0) (2026-10-23)


### ⚠ BREAKING CHANGES

* **filecoin-api:** `Rail.txHash` and the `txHash` of each session key permission are removed, because the indexer's summary tables store no transaction hash. `Rail.settledUpTo` is never null. `/status` and `/health` report one indexer, `ozone`.

### Features

* **filecoin-api:** move the MCP server to MCP SDK v2 ([8def2ed](https://github.com/filecoin-project/agents/commit/8def2ed63849d65bd718ed4265affec7557c02d3)), closes [#88](https://github.com/filecoin-project/agents/issues/88)
* **filecoin-api:** read the indexer's ozone schema and drop foc-observer ([7a58f0b](https://github.com/filecoin-project/agents/commit/7a58f0beaf445df39fa7a7aded1fee70ffb537fa))
* **filecoin-api:** send the rate-limit policy in a RateLimit-Policy header ([#67](https://github.com/filecoin-project/agents/issues/67)) ([b419939](https://github.com/filecoin-project/agents/commit/b419939ff24a8b54e41431243d0463cf4429b84d)), closes [#59](https://github.com/filecoin-project/agents/issues/59)
* **filecoin-api:** serve the MCP server card ([#76](https://github.com/filecoin-project/agents/issues/76)) ([674eb77](https://github.com/filecoin-project/agents/commit/674eb779f0e765360ad39c6c7d67ff6fbd7dbc40))

## [0.4.1](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.4.0...filecoin-api-v0.4.1) (2026-10-20)


### Bug Fixes

* **filecoin-api:** report the release version and tool titles over MCP ([#47](https://github.com/filecoin-project/agents/issues/47)) ([54a7435](https://github.com/filecoin-project/agents/commit/54a7435ebc68c6cea208871c72f5e32884ab843f))

## [0.4.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.3.0...filecoin-api-v0.4.0) (2026-10-16)


### Features

* **filecoin-api:** add search_docs MCP tool backed by GitBook docs search ([#38](https://github.com/filecoin-project/agents/issues/38)) ([8796467](https://github.com/filecoin-project/agents/commit/87964676a3e9d4543178159300c886934fb45403))


### Performance Improvements

* update filecoin-cli and filecoin-api to synapse-core 0.10.2 ([#43](https://github.com/filecoin-project/agents/issues/43)) ([041a490](https://github.com/filecoin-project/agents/commit/041a4909a66e3487c6aefbd41f1e0bd802516873))

## [0.3.0](https://github.com/filecoin-project/agents/compare/filecoin-api-v0.2.0...filecoin-api-v0.3.0) (2026-10-14)


### ⚠ BREAKING CHANGES

* the npm package is `filecoin` and the command is `filecoin`. Environment variables are `FILECOIN_*` instead of `FIL_*`, the config and state folders are named `filecoin`, so existing users log in again. New data sets carry `source: 'filecoin'` and session keys the `filecoin` origin, so data sets tagged `fil` are no longer reused. The plugin installs as `filecoin@filecoin`, and trace attributes use the `filecoin.` prefix.

### Miscellaneous Chores

* rename fil to filecoin ([#15](https://github.com/filecoin-project/agents/issues/15)) ([29b1720](https://github.com/filecoin-project/agents/commit/29b1720acba53a49ec493398b22884a30511ce30))

## [0.2.0](https://github.com/hugomrdias/fil/compare/fil-api-v0.1.0...fil-api-v0.2.0) (2026-10-12)


### Features

* early retrieval links during put, with a provider hint in fil-api ([#65](https://github.com/hugomrdias/fil/issues/65)) ([023073b](https://github.com/hugomrdias/fil/commit/023073b23dd9b8f5b4ba94f55768f89e91b28520))


### Bug Fixes

* **fil-cli:** cancel provider requests on interrupt with synapse-core 0.10.1 ([#68](https://github.com/hugomrdias/fil/issues/68)) ([c5f7e4b](https://github.com/hugomrdias/fil/commit/c5f7e4b059532b60ffaf68c5483ae841ed462f3d))

## 0.1.0 (2026-10-08)


### Features

* **fil-api:** add Cloudflare Worker API and MCP server for Filecoin onchain data ([2fb6b04](https://github.com/hugomrdias/fil/commit/2fb6b04976255409b3b30003c35977cfa73178ca))
* **fil-api:** redirect PieceCIDs and IPFS CIDs to providers via /get/{cid} ([#22](https://github.com/hugomrdias/fil/issues/22)) ([d8f6ab2](https://github.com/hugomrdias/fil/commit/d8f6ab278ae887c622e3f19852f66d26c3bf5561))
* **fil-api:** run the Worker in Frankfurt next to the Hyperdrive pool ([#50](https://github.com/hugomrdias/fil/issues/50)) ([cf568dc](https://github.com/hugomrdias/fil/commit/cf568dc8f9fc74a61c2d7165d07aef5b3b3cfa6b))
* **fil-api:** trace requests with Ray IDs and custom spans, and tighten network routes ([#19](https://github.com/hugomrdias/fil/issues/19)) ([10d9637](https://github.com/hugomrdias/fil/commit/10d96376a9de8731646b6d91ea171a252178e751))
* **fil-app:** improve the is-agentic.com score and say "Filecoin" in prose ([#45](https://github.com/hugomrdias/fil/issues/45)) ([17a7330](https://github.com/hugomrdias/fil/commit/17a7330f23e282c8b353c8138b9a409acc754ae0))


### Bug Fixes

* **fil-api:** address review findings ([3594d1a](https://github.com/hugomrdias/fil/commit/3594d1a4251a8dc12fb6eaf892befebfb1f81d62))
* report indexer lag against the chain head and serve fresh fil-api reads ([#48](https://github.com/hugomrdias/fil/issues/48)) ([4636540](https://github.com/hugomrdias/fil/commit/4636540f7db1af09fc090884acd27e0ff762a69d))
* validate PieceCID v2 in fil-api's piece filter and the explorer search ([#40](https://github.com/hugomrdias/fil/issues/40)) ([7df40c6](https://github.com/hugomrdias/fil/commit/7df40c6621085cf8a89aa36629c83c509d9ab495)), closes [#37](https://github.com/hugomrdias/fil/issues/37)


### Performance Improvements

* **fil-api:** avoid planner traps in rail and owner piece queries, and compose SQL with a typed tag ([#20](https://github.com/hugomrdias/fil/issues/20)) ([7bee9a2](https://github.com/hugomrdias/fil/commit/7bee9a2ad0b141ee1ea6643325864a94574152cf))
