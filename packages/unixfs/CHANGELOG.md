# Changelog

## [0.3.1](https://github.com/filecoin-project/agents/compare/unixfs-v0.3.0...unixfs-v0.3.1) (2026-12-29)


### Bug Fixes

* **unixfs:** cancel imports when another listener stops abort propagation ([de0fff9](https://github.com/filecoin-project/agents/commit/de0fff9a3d9b4dc76685f8df35ccee726955bd68))


### Performance Improvements

* speed up UnixFS, CAR, encryption, and CommP storage pipeline ([#327](https://github.com/filecoin-project/agents/issues/327)) ([8a419a8](https://github.com/filecoin-project/agents/commit/8a419a8d652aba740c42bed58899a141ae469171))
* **unixfs:** adopt iso-hash, iso-base, and iso-protobuf ([888bfad](https://github.com/filecoin-project/agents/commit/888bfadca93ef2d92e35d4ca747957a7d1fee177))
* **unixfs:** use iso-protobuf ProtoReader fast-path constructor ([9e257c3](https://github.com/filecoin-project/agents/commit/9e257c3ad3c566dc4e94cb1bce28cb6a2b80b1ba))


### Dependencies

* update workspace dependencies, pnpm, Node.js, and hono 5 ([#336](https://github.com/filecoin-project/agents/issues/336)) ([f90f1e9](https://github.com/filecoin-project/agents/commit/f90f1e95222c98c9dc0aaa4ed11fcaff24ba1d2f))

## [0.3.0](https://github.com/filecoin-project/agents/compare/unixfs-v0.2.0...unixfs-v0.3.0) (2026-12-11)


### Features

* **unixfs:** add multibase codecs and string CID parsing ([11ff428](https://github.com/filecoin-project/agents/commit/11ff428d3aa9d2a2ddbaadfbd885f7016f42a42d))

## [0.2.0](https://github.com/filecoin-project/agents/compare/unixfs-v0.1.0...unixfs-v0.2.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **unixfs:** Remove LeafImporter, ImportedLeaf, ImportOptions.leafImporter, ImportOptions.fieldOrder, EncodeDagPbOptions.fieldOrder, compareLinkNames, standalone readTag, readBytes, readFixed32, and skipField wrappers from @filecoin-project/unixfs/wire, and the compatibility varint re-exports from @filecoin-project/unixfs/wire (import varint helpers from @filecoin-project/unixfs or @filecoin-project/unixfs/varint instead).

### Code Refactoring

* **unixfs:** remove pure-JS SHA-256, add tryReadSafeVarint, and simplify importer and codecs ([d166c7b](https://github.com/filecoin-project/agents/commit/d166c7b6388149274a221d85eddae8197a5727e4))

## 0.1.0 (2026-12-06)


### Features

* **unixfs:** add zero-dependency UnixFS, DAG-PB, HAMT, importer, and exporter package ([14513a3](https://github.com/filecoin-project/agents/commit/14513a3ec9ff8784390188b9b3e20f34048faec7))
