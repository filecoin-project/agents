# Changelog

## [0.2.0](https://github.com/filecoin-project/agents/compare/unixfs-v0.1.0...unixfs-v0.2.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **unixfs:** Remove LeafImporter, ImportedLeaf, ImportOptions.leafImporter, ImportOptions.fieldOrder, EncodeDagPbOptions.fieldOrder, compareLinkNames, standalone readTag, readBytes, readFixed32, and skipField wrappers from @filecoin-project/unixfs/wire, and the compatibility varint re-exports from @filecoin-project/unixfs/wire (import varint helpers from @filecoin-project/unixfs or @filecoin-project/unixfs/varint instead).

### Code Refactoring

* **unixfs:** remove pure-JS SHA-256, add tryReadSafeVarint, and simplify importer and codecs ([d166c7b](https://github.com/filecoin-project/agents/commit/d166c7b6388149274a221d85eddae8197a5727e4))

## 0.1.0 (2026-12-06)


### Features

* **unixfs:** add zero-dependency UnixFS, DAG-PB, HAMT, importer, and exporter package ([14513a3](https://github.com/filecoin-project/agents/commit/14513a3ec9ff8784390188b9b3e20f34048faec7))
