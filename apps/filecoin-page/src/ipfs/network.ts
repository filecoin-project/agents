/**
 * Where blocks come from. A {@link Network} holds what every request on an
 * origin shares: the provider list of each root, a memory cache, and a
 * persistent store. A {@link Retrieval} fetches the blocks of one request.
 *
 * A retrieval asks for blocks one at a time, in the order a depth-first walk
 * needs them. That is also the order a trustless gateway writes a CAR in, so
 * one CAR request can answer a whole walk: path resolution and then the
 * file's bytes. The caller keeps `plan` pointing at the CAR that would
 * deliver the rest of its walk. When a block is in no cache, the retrieval
 * opens that CAR and reads blocks off it as the walk asks for them. If the
 * stream fails, the next miss opens the plan again from the walk's current
 * position. A provider without CAR support gets one request per block, with
 * read-ahead.
 *
 * @see https://specs.ipfs.tech/http-gateways/trustless-gateway/
 * @module
 */

import { base32 } from 'multiformats/bases/base32'
import type { CID } from 'multiformats/cid'
import { type Block, readCar } from './car.ts'
import { RetrievalError } from './errors.ts'
import { findProviders } from './routing.ts'
import { equalBytes, inlineBytes, verifyBlock } from './verify.ts'

/** The dag-pb multicodec. */
export const DAG_PB = 0x70

/** A persistent byte store, such as the Cache API. Every method may fail silently. */
export interface ByteStore {
  /** The bytes under a key, or `undefined`. */
  get(key: string): Promise<Uint8Array | undefined>
  /** Store bytes under a key. */
  set(key: string, bytes: Uint8Array): Promise<void>
}

/** What a {@link Network} needs. */
export interface NetworkOptions {
  /** Delegated routing base URLs. */
  routers: readonly string[]
  /** Fetch for every request. Tests inject fakes. */
  fetch?: typeof fetch
  /** A store that outlives the service worker. */
  store?: ByteStore
  /** Accept plain-http gateways, for local development. */
  allowHttp?: boolean
  /**
   * Gateway origins tried after every provider the routers list, for
   * content that no listed provider serves over HTTP. A recursive gateway
   * here finds the blocks on the IPFS network itself. Its blocks are
   * checked like any other provider's.
   */
  fallbacks?: readonly string[]
  /** The most bytes of blocks kept in memory. Defaults to 48 MiB. */
  maxMemoryBytes?: number
}

/** Milliseconds a provider list stays fresh. */
const PROVIDERS_FRESH_MS = 10 * 60 * 1000
/** Milliseconds a stale provider list may still be used while a new lookup runs. */
const PROVIDERS_STALE_MS = 24 * 60 * 60 * 1000
/** Milliseconds to wait for one provider's response headers before asking the next one too. */
const HEDGE_MS = 1500
/** Providers asked at once for a root's first request, before any of them has answered one. */
const RACE_WIDTH = 2
/** Milliseconds one provider may take to send response headers. */
const HEADERS_TIMEOUT_MS = 15_000
/** Blocks a CAR stream may deliver that the walk did not ask for, before the stream is dropped. */
const MAX_SKIPPED_BLOCKS = 512
/** CAR requests one retrieval may see fail before it asks only for single blocks. */
const MAX_FAILED_PLANS = 3
/** Raw block requests in flight ahead of the walk. */
const READ_AHEAD = 6

/** The cache key of a CID: its multihash, so CIDv0 and CIDv1 share one entry. */
export const blockKey = (cid: CID): string => base32.encode(cid.multihash.bytes)

/** The gateway origins that serve one root, in the order to try them. */
export class Providers {
  /** The origins found so far. */
  readonly origins: string[] = []
  #done = false
  #waiting: (() => void)[] = []
  /** Origins that do not serve CARs. They get single block requests. */
  readonly noCar = new Set<string>()
  /**
   * Origins that refused a CAR request: with a status a CAR server does not
   * give, or with an answer the browser kept from the page, as Pinata's
   * gateways do with a 401 that has no CORS headers. One that then serves a
   * block moves to {@link Providers.noCar}.
   */
  readonly carRefused = new Set<string>()
  /** Origins no router listed for this root. They stay behind the listed ones. */
  readonly fallbacks = new Set<string>()
  /**
   * Whether a provider has answered a request for this root. Until one has,
   * the order is only the order the routers listed, which says nothing about
   * speed, so the first request asks {@link RACE_WIDTH} providers at once.
   */
  proven = false

  /** Add an origin, unless it is already listed. */
  add(origin: string): void {
    if (this.origins.includes(origin)) return
    this.origins.push(origin)
    this.#wake()
  }

  /**
   * Mark the lookup as finished: no further origin arrives. The fallback
   * origins go last, after everything the routers listed.
   *
   * @param fallbacks - Origins to try when the listed ones have failed.
   */
  finish(fallbacks: readonly string[] = []): void {
    for (const origin of fallbacks) {
      if (this.origins.includes(origin)) continue
      this.fallbacks.add(origin)
      this.origins.push(origin)
    }
    this.#done = true
    this.#wake()
  }

  /** True once the lookup has finished. */
  get done(): boolean {
    return this.#done
  }

  #wake(): void {
    for (const resolve of this.#waiting.splice(0)) resolve()
  }

  /**
   * The origin at a position, waiting for the lookup when it has not found
   * that many yet. `undefined` when the lookup ends with fewer.
   */
  async at(index: number, signal?: AbortSignal): Promise<string | undefined> {
    while (index >= this.origins.length && !this.#done) {
      signal?.throwIfAborted()
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve)
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    signal?.throwIfAborted()
    return this.origins[index]
  }

  /** Move an origin that answered first to the front, so later requests start with it. */
  prefer(origin: string): void {
    this.proven = true
    // A fallback that wins a race does not move ahead of the providers that list the content.
    if (this.fallbacks.has(origin)) return
    const index = this.origins.indexOf(origin)
    if (index > 0) {
      this.origins.splice(index, 1)
      this.origins.unshift(origin)
    }
  }

  /** Move an origin that failed to the back. */
  demote(origin: string): void {
    const index = this.origins.indexOf(origin)
    if (index !== -1 && index < this.origins.length - 1) {
      this.origins.splice(index, 1)
      this.origins.push(origin)
    }
  }
}

/** Blocks in memory, least recently used first, under a byte budget. */
class BlockCache {
  readonly #blocks = new Map<string, Uint8Array>()
  #bytes = 0
  readonly #max: number

  constructor(max: number) {
    this.#max = max
  }

  get(key: string): Uint8Array | undefined {
    const bytes = this.#blocks.get(key)
    if (bytes != null) {
      this.#blocks.delete(key)
      this.#blocks.set(key, bytes)
    }
    return bytes
  }

  set(key: string, bytes: Uint8Array): void {
    if (this.#blocks.has(key) || bytes.length > this.#max) return
    this.#blocks.set(key, bytes)
    this.#bytes += bytes.length
    for (const [oldest, value] of this.#blocks) {
      if (this.#bytes <= this.#max) break
      this.#blocks.delete(oldest)
      this.#bytes -= value.length
    }
  }
}

/** The stored form of a provider list. */
interface StoredProviders {
  at: number
  origins: string[]
}

/** What every retrieval on one origin shares. */
export class Network {
  readonly #options: NetworkOptions
  readonly #fetch: typeof fetch
  readonly #providers = new Map<string, { providers: Providers; at: number }>()
  /** Blocks in memory. */
  readonly memory: BlockCache
  /** Raw block requests in flight, so two walks never fetch one block twice. */
  readonly inflight = new Map<string, Promise<Uint8Array>>()

  /** @param options - The routers, the store, and the fetch to use. */
  constructor(options: NetworkOptions) {
    this.#options = options
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.memory = new BlockCache(options.maxMemoryBytes ?? 48 * 1024 * 1024)
  }

  /** The persistent store, when there is one. */
  get store(): ByteStore | undefined {
    return this.#options.store
  }

  /** Fetch with the injected implementation. */
  fetch(input: string, init: RequestInit): Promise<Response> {
    return this.#fetch(input, init)
  }

  /**
   * The providers of a root. The first call for a root starts a lookup, and
   * later calls share it. A list in the store is used at once: a fresh one
   * as it is, a stale one while a new lookup runs behind it.
   *
   * @param root - The root CID.
   */
  providers(root: CID): Providers {
    const key = root.toString()
    const known = this.#providers.get(key)
    if (known != null && Date.now() - known.at < PROVIDERS_FRESH_MS)
      return known.providers
    const providers = new Providers()
    // A list that is refreshed keeps serving requests from its known origins.
    for (const origin of known?.providers.origins ?? []) providers.add(origin)
    this.#providers.set(key, { providers, at: Date.now() })
    void this.#lookup(root, providers)
    return providers
  }

  /**
   * Record providers found outside the network, such as by the page before
   * the service worker started.
   *
   * @param root - The root CID.
   * @param origins - The gateway origins, best first.
   */
  seed(root: CID, origins: readonly string[]): void {
    if (origins.length === 0) return
    const key = root.toString()
    const known = this.#providers.get(key)
    if (known != null) {
      for (const origin of origins) known.providers.add(origin)
      return
    }
    const providers = new Providers()
    for (const origin of origins) providers.add(origin)
    providers.finish(this.#options.fallbacks)
    this.#providers.set(key, { providers, at: Date.now() })
    void this.#save(root, providers)
  }

  async #lookup(root: CID, providers: Providers): Promise<void> {
    const storeKey = `providers/${root}`
    try {
      const stored = await this.store?.get(storeKey)
      if (stored != null) {
        const saved = JSON.parse(
          new TextDecoder().decode(stored)
        ) as StoredProviders
        const age = Date.now() - saved.at
        if (age < PROVIDERS_STALE_MS)
          for (const origin of saved.origins) providers.add(origin)
        if (age < PROVIDERS_FRESH_MS && saved.origins.length > 0) {
          providers.finish(this.#options.fallbacks)
          return
        }
      }
    } catch {
      // A store that fails is the same as an empty one.
    }
    try {
      await findProviders(root, {
        routers: this.#options.routers,
        fetch: this.#fetch,
        allowHttp: this.#options.allowHttp === true,
        onProvider: (origin) => providers.add(origin),
      })
    } finally {
      const listed = providers.origins.length
      providers.finish(this.#options.fallbacks)
      // An empty answer is not kept: the next request asks the routers again.
      if (listed === 0) this.#providers.delete(root.toString())
      else void this.#save(root, providers)
    }
  }

  async #save(root: CID, providers: Providers): Promise<void> {
    const saved: StoredProviders = {
      at: Date.now(),
      origins: providers.origins.filter(
        (origin) => !providers.fallbacks.has(origin)
      ),
    }
    await this.store
      ?.set(
        `providers/${root}`,
        new TextEncoder().encode(JSON.stringify(saved))
      )
      .catch(() => undefined)
  }
}

/** A CAR request that would deliver the blocks a walk needs next. */
export interface Plan {
  /** The CID the request starts at. */
  cid: CID
  /** The path under that CID, as decoded segments. */
  path: readonly string[]
  /** `block`: the path's blocks and the last one. `entity`: also the file's blocks, or the directory's own. */
  scope: 'block' | 'entity'
  /** For a file, the first and last byte wanted. An open end is `undefined`. */
  bytes?: readonly [number, number | undefined] | undefined
}

/**
 * A provider answered a CAR request with 404. The plan may ask for a path
 * that does not exist, such as a guessed `index.html`, so the walk goes on
 * with single blocks instead of asking every other provider the same thing.
 */
class PlanMiss extends Error {}

/** An open CAR response and the provider it comes from. */
interface CarStream {
  origin: string
  blocks: AsyncGenerator<Block, void, undefined>
  /** Blocks delivered that the walk did not ask for. */
  skipped: number
  /** Blocks delivered that the walk asked for. */
  hits: number
}

/**
 * Run `attempt` against providers until one succeeds. It starts with the
 * first provider, or with the first {@link RACE_WIDTH} while no provider of
 * the root has answered yet. It adds the next one when an attempt fails or
 * takes longer than {@link HEDGE_MS}. The first success wins and the others
 * are aborted. An error that `isFinal` accepts ends the run at once.
 */
async function firstSuccess<T>(
  providers: Providers,
  signal: AbortSignal,
  skip: (origin: string) => boolean,
  attempt: (origin: string, signal: AbortSignal) => Promise<T>,
  isFinal: (error: unknown) => boolean = () => false,
  onFailure: (origin: string) => void = () => undefined
): Promise<{ value: T; origin: string }> {
  signal.throwIfAborted()
  return await new Promise((resolve, reject) => {
    const running = new Map<string, AbortController>()
    const tried = new Set<string>()
    let exhausted = false
    let settled = false
    let lastError: unknown
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      finish()
      for (const controller of running.values()) controller.abort(signal.reason)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const fail = (): void => {
      if (settled || !exhausted || running.size > 0) return
      finish()
      reject(
        tried.size === 0
          ? new RetrievalError(
              'no-providers',
              'No provider that a browser can reach has this content'
            )
          : new RetrievalError(
              'unavailable',
              'Every provider failed to return the content',
              {
                cause: lastError,
              }
            )
      )
    }
    const launch = async (): Promise<void> => {
      if (settled || exhausted) return
      clearTimeout(timer)
      let origin: string | undefined
      try {
        // A failed origin moves to the back of the list, so each launch scans from the front.
        for (let index = 0; ; index++) {
          origin = await providers.at(index, signal)
          if (origin == null || !(tried.has(origin) || skip(origin))) break
        }
      } catch {
        return
      }
      if (settled) return
      if (origin == null) {
        exhausted = true
        fail()
        return
      }
      tried.add(origin)
      const controller = new AbortController()
      running.set(origin, controller)
      timer = setTimeout(() => void launch(), HEDGE_MS)
      // The next launch starts only now, after this origin is marked as tried.
      if (!providers.proven && running.size < RACE_WIDTH) void launch()
      const headers = setTimeout(
        () =>
          controller.abort(
            new RetrievalError('unavailable', 'The provider timed out')
          ),
        HEADERS_TIMEOUT_MS
      )
      const chosen = origin
      attempt(chosen, controller.signal).then(
        (value) => {
          clearTimeout(headers)
          running.delete(chosen)
          if (settled) {
            controller.abort()
            return
          }
          finish()
          for (const other of running.values()) other.abort()
          // The winner's request lives on under the caller's signal.
          signal.addEventListener(
            'abort',
            () => controller.abort(signal.reason),
            {
              once: true,
            }
          )
          providers.prefer(chosen)
          resolve({ value, origin: chosen })
        },
        (error: unknown) => {
          clearTimeout(headers)
          running.delete(chosen)
          if (settled) return
          if (isFinal(error)) {
            // The answer would be the same everywhere, so no other provider is asked.
            finish()
            for (const other of running.values()) other.abort()
            reject(error)
            return
          }
          lastError = error
          providers.demote(chosen)
          onFailure(chosen)
          // A failure can make another origin eligible, and a hedge may have found none a moment ago.
          exhausted = false
          if (running.size === 0) void launch()
          else fail()
        }
      )
    }
    void launch()
  })
}

/** The blocks of one request. */
export class Retrieval {
  readonly #network: Network
  readonly #providers: Providers
  readonly #abort = new AbortController()
  /** Aborts when the request does, or when {@link Retrieval.close} runs. */
  readonly signal: AbortSignal
  /** The CAR request that would deliver what the walk needs next. */
  plan: Plan | undefined
  /** Whether raw leaves go to the persistent store too. Cleared for a large file. */
  persistLeaves = true
  #stream: CarStream | undefined
  /** Origins that failed during this request. Each is tried once per request. */
  readonly #failed = new Set<string>()
  /** Origins that failed to serve a single block during this request. */
  readonly #rawFailed = new Set<string>()
  /** The plan that last failed to open, so one miss never opens it twice. */
  #failedPlan: Plan | undefined
  /** How many plans failed. After {@link MAX_FAILED_PLANS} the request stops asking for CARs. */
  #failedPlans = 0
  /** CIDs the walk will ask for soon, for read-ahead without a CAR. */
  #upcoming: CID[] = []
  readonly #ahead = new Map<string, Promise<Uint8Array>>()

  /**
   * @param network - The origin's shared state.
   * @param root - The root CID, which picks the providers.
   * @param signal - The request's signal.
   */
  constructor(network: Network, root: CID, signal?: AbortSignal) {
    this.#network = network
    this.#providers = network.providers(root)
    this.signal =
      signal == null
        ? this.#abort.signal
        : AbortSignal.any([signal, this.#abort.signal])
  }

  /** Stop every request this retrieval has open. */
  close(): void {
    this.#abort.abort()
    void this.#dropStream()
  }

  /** Tell the retrieval which blocks the walk asks for next, in order. */
  hint(cids: readonly CID[]): void {
    this.#upcoming = [...cids]
  }

  /**
   * A block, checked against its CID.
   *
   * @param cid - The block's CID.
   * @throws {RetrievalError} `no-providers`, `unavailable`, `bad-block`, or `unsupported`.
   */
  async get(cid: CID): Promise<Uint8Array> {
    const inline = inlineBytes(cid)
    if (inline != null) return inline
    const key = blockKey(cid)
    const cached = this.#network.memory.get(key)
    if (cached != null) return cached
    const stored = await this.#network.store
      ?.get(`blocks/${key}`)
      .catch(() => undefined)
    if (stored != null) {
      this.#network.memory.set(key, stored)
      return stored
    }
    this.signal.throwIfAborted()
    const ahead = this.#ahead.get(key)
    if (ahead != null) {
      this.#ahead.delete(key)
      this.#readAhead()
      return await ahead
    }
    if (this.#stream != null) {
      const bytes = await this.#take(cid)
      if (bytes != null) return bytes
    }
    if (
      this.plan != null &&
      this.plan !== this.#failedPlan &&
      this.#failedPlans < MAX_FAILED_PLANS
    ) {
      const plan = this.plan
      if (await this.#open(plan)) {
        const bytes = await this.#take(cid)
        if (bytes != null) return bytes
      }
      this.#failedPlan = plan
      this.#failedPlans++
    }
    this.signal.throwIfAborted()
    const bytes = await this.#raw(cid)
    this.#readAhead()
    return bytes
  }

  /** Keep a verified block in memory, and in the store when it is structure or a small file's leaf. */
  #keep(cid: CID, bytes: Uint8Array): void {
    const key = blockKey(cid)
    this.#network.memory.set(key, bytes)
    if (cid.code === DAG_PB || this.persistLeaves)
      void this.#network.store
        ?.set(`blocks/${key}`, bytes)
        .catch(() => undefined)
  }

  /** Read the open CAR until it delivers `cid`. `undefined` when it ends, fails, or strays. */
  async #take(cid: CID): Promise<Uint8Array | undefined> {
    const stream = this.#stream
    if (stream == null) return undefined
    try {
      for (;;) {
        const { done, value } = await stream.blocks.next()
        if (done === true) break
        await verifyBlock(value.cid, value.bytes)
        this.#keep(value.cid, value.bytes)
        if (equalBytes(value.cid.multihash.bytes, cid.multihash.bytes)) {
          stream.hits++
          return value.bytes
        }
        if (++stream.skipped > MAX_SKIPPED_BLOCKS) break
      }
      // A stream that ends after it helped is spent. One that never helped is a provider to pass over.
      if (stream.hits === 0) this.#failed.add(stream.origin)
    } catch (error) {
      this.signal.throwIfAborted()
      // A bad or broken stream costs this provider its turn, not the request.
      if (error instanceof RetrievalError && error.code === 'unsupported')
        throw error
      this.#failed.add(stream.origin)
      this.#providers.demote(stream.origin)
    }
    await this.#dropStream()
    return undefined
  }

  async #dropStream(): Promise<void> {
    const stream = this.#stream
    this.#stream = undefined
    await stream?.blocks.return().catch(() => undefined)
  }

  /** Open the CAR of a plan on the first provider that answers with one. */
  async #open(plan: Plan): Promise<boolean> {
    await this.#dropStream()
    const path = plan.path
      .map((segment) => `/${encodeURIComponent(segment)}`)
      .join('')
    let query = `?format=car&dag-scope=${plan.scope}`
    if (plan.bytes != null)
      query += `&entity-bytes=${plan.bytes[0]}:${plan.bytes[1] ?? '*'}`
    try {
      const { value, origin } = await firstSuccess(
        this.#providers,
        this.signal,
        (origin) =>
          this.#providers.noCar.has(origin) ||
          this.#failed.has(origin) ||
          this.#fallbackWaits(origin),
        async (origin, signal) => {
          let response: Response
          try {
            response = await this.#network.fetch(
              `${origin}/ipfs/${plan.cid}${path}${query}`,
              {
                headers: {
                  Accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=y',
                },
                signal,
              }
            )
          } catch (error) {
            // Not a timeout or a cancelled request: the browser got no answer it could show.
            if (!signal.aborted) this.#providers.carRefused.add(origin)
            throw error
          }
          const type = response.headers.get('content-type') ?? ''
          if (
            !response.ok ||
            response.body == null ||
            !type.includes('application/vnd.ipld.car')
          ) {
            await response.body?.cancel().catch(() => undefined)
            // A 200 that is not a CAR is a gateway without CAR support.
            if (response.ok) this.#providers.noCar.add(origin)
            if (response.status === 404 || response.status === 410)
              throw new PlanMiss()
            // A missing path, a slow server, and a busy one say nothing about CAR support. Other refusals may.
            if (
              response.status === 501 ||
              (response.status >= 400 &&
                response.status < 500 &&
                response.status !== 408 &&
                response.status !== 429)
            )
              this.#providers.carRefused.add(origin)
            throw new RetrievalError(
              'unavailable',
              `The provider answered ${response.status}`
            )
          }
          this.#providers.carRefused.delete(origin)
          return response.body
        },
        (error) => error instanceof PlanMiss
      )
      this.#stream = { origin, blocks: readCar(value), skipped: 0, hits: 0 }
      return true
    } catch {
      this.signal.throwIfAborted()
      return false
    }
  }

  /**
   * Whether a fallback origin has to wait: a provider that lists the content
   * has not failed during this request. A fallback is never raced against a
   * listed provider, and is never asked for a CAR that a listed provider
   * without CAR support will answer block by block.
   */
  #fallbackWaits(origin: string): boolean {
    if (!this.#providers.fallbacks.has(origin)) return false
    return this.#providers.origins.some(
      (listed) =>
        !this.#providers.fallbacks.has(listed) &&
        !this.#failed.has(listed) &&
        !this.#rawFailed.has(listed)
    )
  }

  /** One block with `?format=raw`, from the first provider that returns the right bytes. */
  #raw(cid: CID): Promise<Uint8Array> {
    const key = blockKey(cid)
    const running = this.#network.inflight.get(key)
    if (running != null) return running
    const request = firstSuccess(
      this.#providers,
      this.signal,
      (origin) => this.#fallbackWaits(origin),
      async (origin, signal) => {
        const response = await this.#network.fetch(
          `${origin}/ipfs/${cid}?format=raw`,
          {
            headers: { Accept: 'application/vnd.ipld.raw' },
            signal,
          }
        )
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw new RetrievalError(
            'unavailable',
            `The provider answered ${response.status}`
          )
        }
        const bytes = new Uint8Array(await response.arrayBuffer())
        await verifyBlock(cid, bytes)
        // It serves blocks and refused a CAR, so it gets no further CAR request.
        if (this.#providers.carRefused.delete(origin))
          this.#providers.noCar.add(origin)
        return bytes
      },
      undefined,
      (origin) => this.#rawFailed.add(origin)
    )
      .then(({ value }) => {
        this.#keep(cid, value)
        return value
      })
      .finally(() => this.#network.inflight.delete(key))
    this.#network.inflight.set(key, request)
    return request
  }

  /** Start raw requests for the blocks the walk asks for next, up to {@link READ_AHEAD} at a time. */
  #readAhead(): void {
    if (this.#stream != null) return
    while (this.#ahead.size < READ_AHEAD) {
      const cid = this.#upcoming.shift()
      if (cid == null) return
      const key = blockKey(cid)
      if (inlineBytes(cid) != null || this.#ahead.has(key)) continue
      if (this.#network.memory.get(key) != null) continue
      const request = this.#raw(cid)
      // The walk reads the rejection when it reaches this block.
      request.catch(() => undefined)
      this.#ahead.set(key, request)
    }
  }
}
