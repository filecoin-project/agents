# @filecoin-project/api-client

A typed client for the [filecoin-api](../../apps/filecoin-api/README.md) REST API. Its types come from filecoin-api's OpenAPI document, and requests go through [openapi-fetch](https://openapi-ts.dev/openapi-fetch/). filecoin-app uses it, and the `filecoin` CLI will use it for its reads.

It is published to npm. It runs wherever `fetch` does, such as browsers, Node.js, and Cloudflare Workers:

```sh
npm install @filecoin-project/api-client
```

Both workspace and npm consumers load JavaScript and type declarations from `dist`. After changing the client or regenerating its schema, run `bun run build` in this package before using it in filecoin-app or the CLI.

```ts
import { createApiClient, unwrap } from '@filecoin-project/api-client'

const api = createApiClient() // https://api.filecoin.io
const { data: providers, nextCursor } = unwrap(
  await api.GET('/v1/{network}/providers', {
    params: { path: { network: 'calibration' } },
  })
)
```

| Export                                                 | Contents                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createApiClient(options)`                             | An openapi-fetch client. `baseUrl` is the filecoin-api origin, and defaults to `DEFAULT_API_URL`, `https://api.filecoin.io`. Paths carry the API version, such as `/v1/{network}/providers` ([versioning](../../apps/filecoin-api/README.md#versioning-and-deprecation)) |
| `unwrap(result)`                                       | Returns a result's data, or throws an `ApiError` with filecoin-api's error `code` and `message`                                                                                                                                                                          |
| `ApiError`                                             | `status`, `code`, and `ApiError.isNotFound(error)`                                                                                                                                                                                                                       |
| `Provider`, `DataSet`, `Piece`, and other schema types | Shortcuts into `components['schemas']`                                                                                                                                                                                                                                   |
| `paths`, `components`, `operations`                    | The generated types, from `src/schema.ts`                                                                                                                                                                                                                                |

## How the types stay current

1. filecoin-api's `openapi.test.ts` compares the document the Worker serves with [`apps/filecoin-api/openapi.json`](../../apps/filecoin-api/openapi.json). After a route or schema change, `bun run --filter filecoin-api gen:openapi` rewrites the file.
2. `bun run gen` generates `src/schema.ts` from that file with [openapi-typescript](https://openapi-ts.dev/cli).
3. `bun run test` fails when `src/schema.ts` differs from what `bun run gen` writes, and `bun run verify` from the repository root runs both tests.

So a pull request that changes the API also updates the client types, and nothing reads the deployed API at build time.

`bun x` runs `openapi-typescript@7.13.0` with its TypeScript 5 peer dependency. TypeScript 7 lacks the compiler API the generator needs. `bun run gen` and `bun run test` need network access the first time Bun downloads the generator ([#26](https://github.com/filecoin-project/agents/issues/26)).

## Development

- `bun run gen`: regenerates `src/schema.ts`
- `bun run build`: compiles `src` to `dist` with `tsconfig.build.json`, for publishing
- `bun run test` checks `src/schema.ts`, then runs Vitest in Node.js over `test/**/*.test.ts`.
- `bun run typecheck` and `bun run lint`
