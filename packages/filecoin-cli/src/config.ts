import { defineStore } from 'clipact'
import * as z from 'zod'
import { DEFAULT_NETWORK, NETWORKS, type Network } from './network.ts'

/** Networks the CLI can target. */
export const NetworkSchema = z.enum(NETWORKS)

export type { Network } from './network.ts'

/**
 * A group key Grant (`fgr1_…`) that `filecoin grants import` (or an
 * interactive paste prompt) checked and saved. `text` opens only with the
 * session key it was made for; the key it opens is never saved. `node` and
 * `expiresAt` repeat what the Grant says, so `filecoin login` can tell which
 * nodes the session holds, and until when, without opening every Grant.
 * `filecoin status` and `filecoin grants ls` open them to check them.
 *
 * @see ../../../docs/filecoin/encryption.md#grants-share-a-key
 */
export const GrantSchema = z.object({
  /** The Grant text, without whitespace. */
  text: z.string(),
  /** `groupKey` for the whole group key, or `group:<path>` for one group. */
  node: z.string(),
  /** When the Grant stops opening, as an ISO 8601 date. */
  expiresAt: z.string(),
})

/** A saved Grant. */
export type StoredGrant = z.infer<typeof GrantSchema>

/**
 * The Grant parameters of the console link of a login that asked for one,
 * from `grantLinkParams`. They are public: the session key's key-agreement
 * public key, its signature over it, the node, and `maxdepth`.
 *
 * @see https://github.com/FilOzone/filecoin-pay-explorer/blob/staging/apps/explorer/src/utils/setupLink.ts
 */
export const GrantRequestSchema = z.object({
  pubkey: z.string(),
  pubkeysig: z.string(),
  node: z.string(),
  maxdepth: z.string(),
})

/** The Grant parameters of a pending request. */
export type GrantRequest = z.infer<typeof GrantRequestSchema>

/**
 * A session key saved by `filecoin login`. `rootAddress` is absent while the
 * login is pending approval in the Filecoin Pay console.
 */
export const SessionSchema = z.object({
  privateKey: z.string(),
  address: z.string(),
  rootAddress: z.string().optional(),
  scopes: z.array(z.string()),
  /** Name requested for the key, recorded on chain as its origin. */
  name: z.string().optional(),
  /** Days until the requested authorization expires. */
  days: z.number().int().optional(),
  /** Block height when the key was created, used to scan for its approval. */
  fromBlock: z.string(),
  /** Earliest expiry among the granted scopes, in Unix seconds. */
  expiresAt: z.string().optional(),
  /**
   * The Grant that `filecoin login --encrypt` or `filecoin grants request`
   * asked the console for and that no imported Grant answers yet. The setup
   * link carries it.
   */
  grantRequest: GrantRequestSchema.optional(),
  /** The group key id (`foc/gkid`) that every saved Grant is for. */
  groupKeyId: z.string().optional(),
  /** Grants of `groupKeyId` for this session key, one per node. */
  grants: z.array(GrantSchema).optional(),
  createdAt: z.string(),
})

/** A saved session. */
export type StoredSession = z.infer<typeof SessionSchema>

/**
 * The session key that `filecoin logout` last forgot. It has no private key:
 * `logout` keeps it only to repeat the console's revoke link, and `login`
 * drops it when it saves a new key. `rootAddress` is absent for a key that
 * login never confirmed, which the owner may still have approved.
 */
export const ForgottenKeySchema = z.object({
  address: z.string(),
  rootAddress: z.string().optional(),
  /** Earliest expiry among the granted scopes, in Unix seconds. */
  expiresAt: z.string().optional(),
})

/** A forgotten session key. */
export type ForgottenKey = z.infer<typeof ForgottenKeySchema>

/** Persisted CLI configuration. */
export const ConfigSchema = z.object({
  /** Default network; `resolveNetwork` falls back to calibration. */
  network: NetworkSchema.optional(),
  sessions: z
    .object({
      mainnet: SessionSchema.optional(),
      calibration: SessionSchema.optional(),
    })
    .default({}),
  forgotten: z
    .object({
      mainnet: ForgottenKeySchema.optional(),
      calibration: ForgottenKeySchema.optional(),
    })
    .default({}),
})

/**
 * The CLI's store: `config.json` in clipact's folder for `filecoin`, which
 * `FILECOIN_CONFIG_DIR` moves. clipact writes it atomically with mode 0600
 * under a lock, and reports a corrupt file as `config_invalid`.
 *
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#storage
 */
export const store = defineStore({ schema: ConfigSchema })

/** The opened configuration store, an iso-conf `Conf`. */
export type Config = Awaited<ReturnType<typeof store.get>>

/**
 * Resolve the network: the command input (a `--network` flag or
 * `FILECOIN_NETWORK`, merged by clipact), then the config file, then calibration.
 */
export function resolveNetwork(
  input: Network | undefined,
  config: Pick<Config, 'get'>
): Network {
  return input ?? config.get('network') ?? DEFAULT_NETWORK
}

/**
 * Save the session for `network` and drop the record of the key that
 * `logout` last forgot there, so `logout` never repeats a revoke link for a
 * key the new login replaced.
 */
export function saveSession(
  config: Pick<Config, 'set' | 'delete'>,
  network: Network,
  session: StoredSession
): void {
  config.set(`sessions.${network}`, session)
  config.delete(`forgotten.${network}`)
}
