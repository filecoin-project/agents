# Changelog

## [0.1.1](https://github.com/filecoin-project/agents/compare/car-v0.1.0...car-v0.1.1) (2026-12-29)


### Bug Fixes

* **car:** encode raw Uint8Array roots as tag-42 CIDs and reject float versions ([908c3cd](https://github.com/filecoin-project/agents/commit/908c3cda747b2bd69e09989da443c6282e38f562))
* **car:** interrupt pending reads when the reader closes ([c6d873d](https://github.com/filecoin-project/agents/commit/c6d873d5980afaeac0ccee96aa5a93a2bf1193c5))


### Performance Improvements

* **car:** freeze iso-cbor options and encode root CIDs directly ([dcc33e0](https://github.com/filecoin-project/agents/commit/dcc33e0318733e54d7a7c9f9e2ba0fd64e306b06))
* speed up UnixFS, CAR, encryption, and CommP storage pipeline ([#327](https://github.com/filecoin-project/agents/issues/327)) ([8a419a8](https://github.com/filecoin-project/agents/commit/8a419a8d652aba740c42bed58899a141ae469171))


### Dependencies

* **car:** encode and decode CARv1 headers with iso-cbor ([5d0f902](https://github.com/filecoin-project/agents/commit/5d0f90233092b180f7510f0c36710135abfd76ca))

## 0.1.0 (2026-12-06)


### Features

* **car:** add CARv1 header codec, streaming reader, indexer, and writer ([3426c95](https://github.com/filecoin-project/agents/commit/3426c954336bd493706b8a71ada31ab1010c9896))
