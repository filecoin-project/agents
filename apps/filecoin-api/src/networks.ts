/**
 * Schema the FilOzone indexer writes to; every network's database uses the
 * same name.
 *
 * @see https://github.com/FilOzone/indexer
 */
const SCHEMA = 'ozone'

/**
 * Filecoin Pay token address of native FIL. Filecoin Pay treats the zero
 * address as FIL rather than as an ERC-20.
 *
 * @see https://github.com/FilOzone/filecoin-pay/blob/main/src/FilecoinPayV1.sol
 */
const NATIVE_FIL = '0x0000000000000000000000000000000000000000'

/**
 * Calibration genesis Unix timestamp in seconds (`2022-11-01T18:13:00Z`).
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/main/packages/synapse-core/src/chains.ts
 */
const CALIBRATION_GENESIS_TIMESTAMP = 1_667_326_380

/**
 * Calibration USDFC ERC-20 contract address.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/main/packages/synapse-core/src/chains.ts
 */
const CALIBRATION_USDFC = '0xb3042734b608a1B16e9e86B374A3f3e389B4cDf0'

/**
 * Mainnet genesis Unix timestamp in seconds (`2020-08-24T22:00:00Z`).
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/main/packages/synapse-core/src/chains.ts
 */
const MAINNET_GENESIS_TIMESTAMP = 1_598_306_400

/**
 * Mainnet USDFC ERC-20 contract address.
 *
 * @see https://github.com/FilOzone/synapse-sdk/blob/main/packages/synapse-core/src/chains.ts
 */
const MAINNET_USDFC = '0x80B98d3aa09ffff255c3ba4A241111Ff1262F045'

/**
 * Decimals of the payment tokens the API formats, by lowercase token address:
 * the network's USDFC and native FIL. Amounts in any other token stay in base
 * units.
 */
function knownTokens(usdfc: string): Readonly<Record<string, number>> {
  return { [usdfc.toLowerCase()]: 18, [NATIVE_FIL]: 18 }
}

/**
 * Filecoin networks served by the API and the indexer schema behind each.
 * `genesisTimestamp` turns a block number into a time: Filecoin epochs are
 * exactly 30 seconds, so the indexer stores no timestamps. `tokens` maps a
 * payment token address to its decimals.
 *
 * @see https://docs.filecoin.io/networks
 * @see https://github.com/FilOzone/synapse-sdk/blob/main/packages/synapse-core/src/chains.ts
 */
export const NETWORKS = {
  calibration: {
    name: 'calibration',
    chainId: 314159,
    binding: 'HYPERDRIVE_CALIBRATION',
    schema: SCHEMA,
    genesisTimestamp: CALIBRATION_GENESIS_TIMESTAMP,
    tokens: knownTokens(CALIBRATION_USDFC),
  },
  mainnet: {
    name: 'mainnet',
    chainId: 314,
    binding: 'HYPERDRIVE_MAINNET',
    schema: SCHEMA,
    genesisTimestamp: MAINNET_GENESIS_TIMESTAMP,
    tokens: knownTokens(MAINNET_USDFC),
  },
} as const

/** Network name used in the `/{network}` path segment and MCP tool input. */
export type NetworkName = keyof typeof NETWORKS

/** Static configuration of one network. */
export type Network = (typeof NETWORKS)[NetworkName]

/** Every supported network name, in display order. */
export const NETWORK_NAMES = Object.keys(NETWORKS) as [
  NetworkName,
  ...NetworkName[],
]

/**
 * Worker bindings. Every network's Hyperdrive binding is optional so a
 * network can be served before its database is configured. The vars are
 * plain strings, because `cf workers types` infers literal values from the
 * config, and tests override them.
 */
export type Bindings = Omit<
  Env,
  Network['binding'] | 'MCP_HOSTS' | 'MCP_PUBLIC_URL' | 'IPNI_URL'
> & {
  [K in Network['binding']]?: Hyperdrive
} & {
  MCP_HOSTS: string
  MCP_PUBLIC_URL: string
  /** IPNI instance `/get/{cid}` asks when the indexer has no copy. */
  IPNI_URL: string
}

/** Whether `name` is a supported network. */
export function isNetworkName(name: string): name is NetworkName {
  return Object.hasOwn(NETWORKS, name)
}
