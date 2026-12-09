import { calibration, mainnet } from '@filoz/synapse-core/chains'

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
 */
export const NETWORKS = {
  calibration: {
    name: 'calibration',
    chainId: 314159,
    binding: 'HYPERDRIVE_CALIBRATION',
    schema: SCHEMA,
    genesisTimestamp: calibration.genesisTimestamp,
    tokens: knownTokens(calibration.contracts.usdfc.address),
  },
  mainnet: {
    name: 'mainnet',
    chainId: 314,
    binding: 'HYPERDRIVE_MAINNET',
    schema: SCHEMA,
    genesisTimestamp: mainnet.genesisTimestamp,
    tokens: knownTokens(mainnet.contracts.usdfc.address),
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
