# Changelog

## [0.2.3](https://github.com/filecoin-project/agents/compare/filecoin-page-v0.2.2...filecoin-page-v0.2.3) (2026-12-29)


### Bug Fixes

* **filecoin-page:** reject private IP origins with iso-ip-codec and adopt iso-web/lru and iso-base ([445d195](https://github.com/filecoin-project/agents/commit/445d1950473630a5a20b0986bf40002c0fb1e100))


### Dependencies

* **filecoin-page:** update minor and patch dependencies ([c6c3239](https://github.com/filecoin-project/agents/commit/c6c32392eaa5a413b966c48412487d3cf4392e2c))
* update workspace dependencies, pnpm, Node.js, and hono 5 ([#336](https://github.com/filecoin-project/agents/issues/336)) ([f90f1e9](https://github.com/filecoin-project/agents/commit/f90f1e95222c98c9dc0aaa4ed11fcaff24ba1d2f))

## [0.2.2](https://github.com/filecoin-project/agents/compare/filecoin-page-v0.2.1...filecoin-page-v0.2.2) (2026-12-13)


### Bug Fixes

* **filecoin-page:** keep providers racing until the first requested block verifies ([#279](https://github.com/filecoin-project/agents/issues/279)) ([31bbdfd](https://github.com/filecoin-project/agents/commit/31bbdfd4b6aa5c6422a120d060f8b947b02a417f))

## [0.2.1](https://github.com/filecoin-project/agents/compare/filecoin-page-v0.2.0...filecoin-page-v0.2.1) (2026-12-11)


### Bug Fixes

* **filecoin-page:** send the renamed filecoin-api query parameters ([2d78022](https://github.com/filecoin-project/agents/commit/2d780227d04cf0387115c1c772dce91081237e5e))


### Performance Improvements

* **filecoin-page:** lazy-load share decryption and drop viem wallet client ([65bff7d](https://github.com/filecoin-project/agents/commit/65bff7dab6cc2c68e4fe438407ff937bee62418a))


### Dependencies

* **filecoin-page:** replace multiformats with @filecoin-project/unixfs ([f605c10](https://github.com/filecoin-project/agents/commit/f605c1018de23602113449f43a5aa0687998164c))
* **filecoin-page:** update minor and patch dependencies ([9cca748](https://github.com/filecoin-project/agents/commit/9cca7485700103aab84a475eb6ec4c18ccdeef72))
* **filecoin-page:** update minor and patch dependencies ([f75d45c](https://github.com/filecoin-project/agents/commit/f75d45c1c900e5846d5ccbae7362aecd29cdfc8a))

## [0.2.0](https://github.com/filecoin-project/agents/compare/filecoin-page-v0.1.0...filecoin-page-v0.2.0) (2026-12-06)


### Features

* **filecoin-page:** open an encrypted upload with the owner's wallet ([5c560e9](https://github.com/filecoin-project/agents/commit/5c560e9ebf959e5099a3ada7472c295ab57cdf6c))
* **filecoin-page:** support _redirects files and single-page apps ([#204](https://github.com/filecoin-project/agents/issues/204)) ([f4dc4bc](https://github.com/filecoin-project/agents/commit/f4dc4bc0caf6a6bbc6957410f90960c07edd1d1f))


### Performance Improvements

* **filecoin-page:** use @filecoin-project/unixfs and @filecoin-project/car in the gateway and piece indexer ([a587485](https://github.com/filecoin-project/agents/commit/a5874859e880b1084eab5ab80269c2cee7a5709c))

## 0.1.0 (2026-12-04)


### Features

* **filecoin-page:** add a help page at /help ([#201](https://github.com/filecoin-project/agents/issues/201)) ([3ea2fba](https://github.com/filecoin-project/agents/commit/3ea2fbab335c3d901357bcf5db0bfa81fcc88407))
* **filecoin-page:** add the filecoin.page browser gateway ([111c756](https://github.com/filecoin-project/agents/commit/111c756c78ca22aef8b364ff65ee7f6f1f6efcd6))
* **filecoin-page:** open a PieceCID v2 straight from a storage provider ([#200](https://github.com/filecoin-project/agents/issues/200)) ([274eca5](https://github.com/filecoin-project/agents/commit/274eca5171729cca8847e3b96da7ce86857e4214))


### Bug Fixes

* **filecoin-page:** clear up four rough edges found on the live site ([#203](https://github.com/filecoin-project/agents/issues/203)) ([9765037](https://github.com/filecoin-project/agents/commit/97650371f8c0872a97af16aa4b560411d0a4032b))
