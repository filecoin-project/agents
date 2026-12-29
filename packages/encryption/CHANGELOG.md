# Changelog

## [0.5.1](https://github.com/filecoin-project/agents/compare/encryption-v0.5.0...encryption-v0.5.1) (2026-12-29)


### Bug Fixes

* **encryption:** reject Windows device names and honor Grant cancellation ([0142370](https://github.com/filecoin-project/agents/commit/01423705a2bdb0c5ddcbf93f1b0123dd3a068364))


### Performance Improvements

* **encryption:** use iso-base for base64url and hex codecs ([f55b99c](https://github.com/filecoin-project/agents/commit/f55b99c03e43b0620144ab035a70215b5aee73f5))
* speed up UnixFS, CAR, encryption, and CommP storage pipeline ([#327](https://github.com/filecoin-project/agents/issues/327)) ([8a419a8](https://github.com/filecoin-project/agents/commit/8a419a8d652aba740c42bed58899a141ae469171))


### Dependencies

* **encryption:** update @filoz/keysmith to 0.3.1 ([ee13489](https://github.com/filecoin-project/agents/commit/ee1348919fec791748a0f343b6f17ff0a462f4db))

## [0.5.0](https://github.com/filecoin-project/agents/compare/encryption-v0.4.0...encryption-v0.5.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **encryption:** Returned CID values (ParsedShare.rootCid, InnerCarPlan.root, InnerCarPlan.entryCid, MetadataNode.cid, LeafPlacement.cid, and CarLayout.metadata[].cid) are now @filecoin-project/unixfs Cid objects rather than multiformats CID instances. Use equalCidBytes, sameCid, and toCidV1 from @filecoin-project/unixfs/cid instead of CID.prototype.equals and CID.prototype.toV1.

### Dependencies

* **encryption:** replace multiformats with @filecoin-project/unixfs ([85a9145](https://github.com/filecoin-project/agents/commit/85a9145334b90f5d930a710043b454f04366898c))

## [0.4.0](https://github.com/filecoin-project/agents/compare/encryption-v0.3.0...encryption-v0.4.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **encryption:** Group names must now be 1 to 32 lowercase ASCII characters (a-z, 0-9, ".", "_", and "-"), starting with a letter or digit, with 1 to 8 segments and at most 128 bytes total. Uppercase, whitespace, and non-ASCII group names are refused on write and on read.
* **encryption:** Remove READ_KEY, READ_RESTRICTED, DataSetVisibility, and dataSetVisibility from @filecoin-project/encryption and @filecoin-project/encryption/group-key. Remove carHeader, encodeVarint, sectionLength, RAW_CODEC, DAG_PB_CODEC, and SHA256_CODE from @filecoin-project/encryption and @filecoin-project/encryption/car (import these helpers and constants directly from @filecoin-project/car and @filecoin-project/unixfs).
* **encryption:** DEFAULT_VIEWER_URL is renamed to FILECOIN_VIEWER_URL and now defaults to https://filecoin.page/. Update imports from DEFAULT_VIEWER_URL to FILECOIN_VIEWER_URL.

### Features

* **encryption:** rename DEFAULT_VIEWER_URL to FILECOIN_VIEWER_URL and add share helpers ([ed615e5](https://github.com/filecoin-project/agents/commit/ed615e5e5c44731a17075f432b991bea162c19ef))


### Performance Improvements

* **encryption:** split internal modules to minimize consumer bundles ([d445f64](https://github.com/filecoin-project/agents/commit/d445f64c8e39c6d9f29761e07c177fa8f9cfba44))
* **filecoin-page:** lazy-load share decryption and drop viem wallet client ([65bff7d](https://github.com/filecoin-project/agents/commit/65bff7dab6cc2c68e4fe438407ff937bee62418a))


### Dependencies

* **encryption:** update @filoz/keysmith to 0.3.0 ([5c6d805](https://github.com/filecoin-project/agents/commit/5c6d80568e11f302a5e485f782f825d4c6ba0bd1))


### Code Refactoring

* **encryption:** simplify unpacker, error filtering, and share verification and drop unused exports ([38272d3](https://github.com/filecoin-project/agents/commit/38272d373886421092d3dcc68a8008d2420e83e2))

## [0.3.0](https://github.com/filecoin-project/agents/compare/encryption-v0.2.0...encryption-v0.3.0) (2026-12-06)


### Features

* **encryption:** read a byte range of one file from an archive ([71aab66](https://github.com/filecoin-project/agents/commit/71aab664ea3d604e19f29781b505026f234aa26e))
* **encryption:** sign once for an owner read when the commitment is known ([324f66f](https://github.com/filecoin-project/agents/commit/324f66fe973f682b2dd0d1b2c7c4176b67c47a01))


### Performance Improvements

* **encryption:** replace ipfs-unixfs, dag-pb, and dag-cbor with @filecoin-project/unixfs and @filecoin-project/car ([e9f76ea](https://github.com/filecoin-project/agents/commit/e9f76eaca2b32d2dbb4d9a53c3d053a486abf25b))

## [0.2.0](https://github.com/filecoin-project/agents/compare/encryption-v0.1.0...encryption-v0.2.0) (2026-12-02)


### Features

* **encryption:** use Keysmith 0.2.1 and FEE 0.1.2 and drop their workarounds ([#186](https://github.com/filecoin-project/agents/issues/186)) ([d4b0f42](https://github.com/filecoin-project/agents/commit/d4b0f423c28a3465c1dd52ffd8f2e4499b8ea334))

## 0.1.0 (2026-11-28)


### Features

* **encryption:** add Filecoin's encrypted upload format ([9c452ff](https://github.com/filecoin-project/agents/commit/9c452ff82d937f6d2e1a0f35387d4ec81a7ce9b5))
