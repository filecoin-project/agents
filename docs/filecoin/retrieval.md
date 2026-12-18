# Retrieval through `/get/{cid}`

[`GET /get/{cid}`](../../apps/filecoin-api/src/routes/retrieval.ts) returns a `302` redirect to a storage provider or [filecoin.page](filecoin-page.md). The client downloads and verifies the bytes. The destination can still return `404`.

The route combines the Filecoin Warm Storage Service indexer with the [InterPlanetary Network Indexer](https://docs.ipfs.tech/concepts/ipni/) (IPNI). The first tracks copies on chain. IPNI can also find individual blocks and providers outside Warm Storage.

## Request and responses

`GET https://api.filecoin.io/get/{cid}?network=mainnet&browser=false`

| Parameter  | Meaning                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cid`      | A PieceCID v2 for the stored bytes, or an IPFS CID for a root, file, or block. The [parser](../../apps/filecoin-api/src/cid.ts) normalizes IPFS CIDs to base32 CIDv1. |
| `network`  | `mainnet` (default) or `calibration`. Selects the indexer and provider registry. IPNI results can span both networks.                                                 |
| `browser`  | `true` requests a browser view when an IPFS root is available. Defaults to `false`.                                                                                   |
| `provider` | Optional decimal provider ID from `0` through `9223372036854775807`. The route checks this hint only after a cache and indexer miss.                                  |

The route forwards all other query parameters, including `format=car` and `filename`, and preserves any path in the provider's service URL.

| Request                                                                                  | `Location`                                          |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------- |
| IPFS CID with `browser=true`                                                             | `https://filecoin.page/ipfs/{cid}` without a lookup |
| Other IPFS request                                                                       | `{serviceUrl}/ipfs/{cid}`                           |
| PieceCID with `browser=true` and a valid `ipfsRootCID` on the selected IPFS-indexed copy | `https://filecoin.page/ipfs/{root}`                 |
| Other PieceCID request resolved by the indexer or hint                                   | `{serviceUrl}/public/{cid}`                         |
| Other PieceCID request resolved by IPNI, even for a registry provider                    | `{serviceUrl}/piece/{cid}`                          |

### Redirect headers

| Lookup                                                                | `X-Source`                 | `X-Cache`                 | `Cache-Control`         |
| --------------------------------------------------------------------- | -------------------------- | ------------------------- | ----------------------- |
| IPFS CID with `browser=true`                                          | Absent                     | `none`                    | `public, max-age=86400` |
| All other redirects, including a PieceCID that opens on filecoin.page | `index`, `hint`, or `ipni` | `hit`, `stale`, or `miss` | `public, max-age=60`    |

On 2026-12-13 both requests below redirected to the same root on filecoin.page. Only the PieceCID required a lookup, so it returned `X-Source: index` and the shorter lifetime.

```bash
root=bafybeifpcriegmv2dsl36wvstwng3xcqwxsgfrq6wvszqeid5blb6coifi
piece=bafkzcibezhjacc4c5tqq7zdnvvgghf4i6epou7ajl5ubu5utixzhsucjki47cazleu
for cid in "$root" "$piece"; do
  curl -sS -D - -o /dev/null "https://api.filecoin.io/get/$cid?network=calibration&browser=true"
done
```

The route records `filecoin.cid.kind` on the trace span. After a lookup it adds `filecoin.cache` and, when available, `filecoin.retrieval.source` and `filecoin.provider_id`. The IPNI request has its own `fetch` span.

### Errors

[Error responses](../../apps/filecoin-api/src/errors.ts) carry `error.code` and `error.message`. Validation failures also include `error.issues`.

| Status | Code               | Cause                                                                                                                                                   |
| ------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | `invalid_request`  | Invalid CID, legacy PieceCID v1, or invalid `network`, `browser`, or `provider` value                                                                   |
| `404`  | `not_found`        | No usable target. An IPNI `404` or a successful lookup with no matching transport can lead here.                                                        |
| `429`  | `rate_limited`     | The client IP exceeded the [shared API limit](agent-discovery.md#ratelimit-policy) of 120 requests per minute. The response includes `Retry-After: 60`. |
| `500`  | `internal_error`      | Unexpected failure, such as a database query error                                                                                                      |
| `502`  | `ipni_unavailable`    | The route needed IPNI and the lookup failed, timed out, or returned malformed JSON.                                                                     |
| `503`  | `service_unavailable` | The indexer database could not be reached or dropped the connection after a retry.                                                                      |

## How the route chooses a provider

The IPFS browser redirect skips provider selection. Every other request checks the [target cache](#what-the-route-caches) first. Even a stale IPNI target takes precedence over a new `provider` hint.

On a cache miss the hint determines which lookups run together.

- **Without a hint**, the route starts the indexer query and IPNI lookup in parallel. An indexed copy wins even if IPNI replies first. The route cancels any pending IPNI request. If the indexer has no copy, the route uses the IPNI result.
- **With a hint**, the route asks the indexer first. On a miss it checks the ID against the network's active providers. A match supplies a service URL without proving the provider holds the CID. Only an unusable hint leads to IPNI. This lets a client reach a parked piece before the indexer sees the commit.

If the network has no database binding and no cached provider list, the route ignores hints and uses IPNI order. A database query that throws instead returns an error.

### Indexed copies

The [indexer query](../../apps/filecoin-api/src/queries/pieces.ts) matches `pieces.cid` for a PieceCID. For IPFS content it matches `pieces.ipfs_root_cid` only in data sets with `with_ipfs_indexing`. A child CID only matches if a piece also lists it as a root.

The query excludes removed pieces and deleted data sets. It requires an active provider, an active PDP product, and an HTTP or HTTPS service URL. It sorts by endorsement, then approval, then earliest `added_at_block`. The indexer takes priority because IPNI can still list a withdrawn copy.

### IPNI fallback

The [IPNI client](../../apps/filecoin-api/src/ipni.ts) asks one [delegated router](https://specs.ipfs.tech/routing/http-routing-v1/), configured by `IPNI_URL` and set to `https://cid.contact`. It requests `/routing/v1/providers/{cid}` with `Accept: application/x-ndjson`. It stops after 20 records, including unusable ones, and times out after five seconds.

The client accepts only `peer` records with an ID and a matching protocol.

| CID         | Protocol                                                                                                                      | Path           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------- |
| IPFS        | `transport-ipfs-gateway-http` (`0x0920`)                                                                                      | `/ipfs/{cid}`  |
| PieceCID v2 | `transport-filecoin-piece-http` (`0x0930`, [FRC-0066](https://github.com/filecoin-project/FIPs/blob/master/FRCs/frc-0066.md)) | `/piece/{cid}` |

For each peer the client takes the first HTTPS DNS address and drops duplicate origins. It accepts `/dns`, `/dns4`, and `/dns6` over TCP with `/https`, `/tls/http`, or `/tls/sni/{name}/http`. It skips IP literals, plain HTTP, and Bitswap-only peers.

Once IPNI returns usable providers, the route matches their `URL.host` against the [active provider list](../../apps/filecoin-api/src/queries/providers.ts). Endorsed matches come first, followed by approved matches, other registry matches, and unmatched providers. IPNI order breaks ties. A match uses the registry's service URL, including its path. An unmatched provider uses its advertised origin.

## What the route caches

The [Workers Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) keeps entries per data center. The route uses two keys under the fixed origin `https://api.filecoin.cloud`, so every hostname shares the same cache entries.

| Key                                  | Value                                                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `/__cache/v3/{network}/{kind}/{cid}` | Target from the indexer or IPNI, including source and any indexed root. `kind` is `piece` or `ipfs`.                  |
| `/__cache/v3/{network}/providers`    | Active providers for hint checks and IPNI ranking. A newly registered provider can be missing until the next refresh. |

Both entries stay fresh for 10 minutes and can remain cached for up to 24 hours total. A stale hit returns immediately and triggers a [background refresh](../../apps/filecoin-api/src/swr-cache.ts). To refresh a target, the route ignores hints and calls IPNI only if the indexer finds no copy. A confirmed miss removes the old target. A failed refresh leaves it in place.

The Worker stores neither misses nor targets selected by hint. The 60-second HTTP cache lifetime still applies to a hinted redirect. A cached index or IPNI target can serve both browser and download requests because the route builds `Location` after selecting the target.

## Callers and verification

- [`filecoin put`](architecture.md#the-put-flow) returns `urls.piece`. Plain uploads also get `urls.browser`, using the root CID when available. Early piece links carry the provider ID. Root browser links and final links omit it.
- [`filecoin get`](architecture.md#the-get-flow) uses a saved provider for a local resource and the API for unknown CIDs and share links. It verifies IPFS blocks while extracting a root. For a PieceCID it verifies the complete download. A plain CAR stays a CAR. Encrypted pieces decrypt by default, even with out-of-order blocks. `--no-decrypt` keeps the stored piece. Share links always decrypt.
- The [explorer](../../apps/filecoin-app/src/lib/retrieval.ts) sets `browser=true`. [filecoin.page](filecoin-page.md#pieces) also calls `/get` for whole pieces and verifies them before display.

## Decisions and measurements

The API queries cid.contact directly to rank providers and preserve the caller's format. In the November 2026 checks, `fetch.cid.contact` added a redirect and forced `format=car` for IPFS. The API uses a single router and matches hosts without storing the registry's `ipniPeerId`, `ipniPiece`, or `ipniIpfs` capabilities.

At [Curio `83dd053`](https://github.com/filecoin-project/curio/blob/83dd053e58ae0d43408a00c910b31247a9e4eba8/tasks/indexing/task_pdp_v0_ipni.go#L139-L198), public payloads and private pieces have separate advertisement contexts. The [public index](https://github.com/filecoin-project/curio/blob/83dd053e58ae0d43408a00c910b31247a9e4eba8/tasks/indexing/task_pdp_v0_ipni.go#L330-L344) advertises block multihashes. Private advertisements use the PieceCID and `0x0922` metadata to select `/download/{pieceCid}`. The API skips that transport. [Restricted data sets](encryption.md#private-data-sets-gate-the-ciphertext-too) require separate authorization. Provider versions and indexing delays vary. IPNI can miss a new upload or child CID. A public block advertisement alone cannot resolve the PieceCID. The route already accepts public piece advertisements with `0x0930` when providers publish them.

On 2026-11-10, before the route used IPNI, we compared mainnet lookups from Lisbon. Only the indexer found the sampled PieceCIDs. Only cid.contact found the child blocks.

| Sample                       | cid.contact | Indexer alone |
| ---------------------------- | ----------- | ------------- |
| 4 PieceCIDs                  | 0           | 4             |
| 78 IPFS roots                | 73          | 76            |
| 4 child blocks from one root | 4           | 0             |

Three of the five roots missing from cid.contact were copies of the same 418 MB `ipfs2fil` upload. The cause remained unknown and didn't affect the fallback decision. Cold cid.contact lookups took 350–490 ms and repeats took 50–90 ms. Its CDN advertised up to 20 minutes of caching for `404` responses.

On 2026-11-16, a calibration provider returned three root-first blocks from `/ipfs/{root}`. The original piece contained four child-first blocks, including an unreferenced empty directory. Both responses passed CID checks. The current [CLI packer](architecture.md#car-packing) writes root-first CARs and deduplicates blocks.
