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
import { type Block, MAX_SECTION_BYTES, readCar } from './car.ts'
import { RetrievalError } from './errors.ts'
import { findProviders, MAX_PROVIDERS } from './routing.ts'
import { canVerify, equalBytes, inlineBytes, verifyBlock } from './verify.ts'

/** The dag-pb multicodec. */
export const DAG_PB = 0x70

/** A persistent byte store, such as the Cache API. Every method may fail silently. */
export interface ByteStore {
  /** The bytes under a key, or `undefined`. */
  get(key: string): Promise<Uint8Array | undefined>
  /** Store bytes under a key. */
  set(key: string, bytes: Uint8Array): Promise<void>
  /** Remove a key. */
  delete?(key: string): Promise<void>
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
  /** Milliseconds an open CAR may go without delivering its next block. Defaults to 15 seconds. */
  carIdleMs?: number
}

/** Milliseconds a provider list stays fresh. */
const PROVIDERS_FRESH_MS = 10 * 60 * 1000
/**
 * Milliseconds a list with nothing but fallbacks is used after a page reported that no gateway
 * is listed. It covers the requests of one page load. A later retry asks the routers again, so
 * content that a provider started to announce in the meantime is found.
 */
export const EMPTY_SEED_FRESH_MS = 5000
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
/** Milliseconds an open CAR may go without delivering its next block. */
const CAR_IDLE_MS = 15_000
/** Roots whose provider lists are kept in memory. An origin serves one root, and a DNSLink name a few over time. */
const MAX_ROOTS = 32
/** Raw block requests in flight ahead of the walk. */
export const READ_AHEAD = 6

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
  /** Origins a page added while the lookup ran. They are stored with what the routers list. */
  readonly seeded = new Set<string>()
  /**
   * Whether a provider has answered a request for this root. Until one has,
   * the order is only the order the routers listed, which says nothing about
   * speed, so the first request asks {@link RACE_WIDTH} providers at once.
   */
  proven = false

  /** Add an origin a router listed, unless it is already listed. It goes ahead of every fallback. */
  add(origin: string): void {
    if (this.origins.includes(origin)) return
    const fallback = this.origins.findIndex((known) =>
      this.fallbacks.has(known)
    )
    if (fallback === -1) this.origins.push(origin)
    else this.origins.splice(fallback, 0, origin)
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

  /** Move an origin that failed to the back of the listed origins. The fallbacks stay behind it. */
  demote(origin: string): void {
    if (this.fallbacks.has(origin)) return
    const index = this.origins.indexOf(origin)
    if (index === -1) return
    this.origins.splice(index, 1)
    this.add(origin)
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
    // A block read from a CAR is a view of a network chunk. Kept as it is, a small block would
    // hold the whole chunk in memory, outside the budget, so it is copied out.
    const own =
      bytes.byteLength < bytes.buffer.byteLength ? bytes.slice() : bytes
    this.#blocks.set(key, own)
    this.#bytes += own.length
    for (const [oldest, value] of this.#blocks) {
      if (this.#bytes <= this.#max) break
      this.#blocks.delete(oldest)
      this.#bytes -= value.length
    }
  }
}

/** A raw block request that several retrievals may wait on. */
interface Inflight {
  promise: Promise<Uint8Array>
  controller: AbortController
  /** Retrievals still waiting on the block. */
  readers: number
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
  /**
   * Raw block requests in flight, so two walks never fetch one block twice.
   * Each runs under a signal of its own and stops when its last reader has
   * gone, so one cancelled request never fails another.
   */
  readonly inflight = new Map<string, Inflight>()

  /** @param options - The routers, the store, and the fetch to use. */
  constructor(options: NetworkOptions) {
    this.#options = options
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.memory = new BlockCache(options.maxMemoryBytes ?? 48 * 1024 * 1024)
  }

  /** Milliseconds an open CAR may go without delivering its next block. */
  get carIdleMs(): number {
    return this.#options.carIdleMs ?? CAR_IDLE_MS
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
    const carried = new Set<string>()
    // A list that is refreshed keeps serving requests from its known origins.
    // A fallback is not copied as a listed one: finish() puts it back last.
    if (known != null) {
      const old = known.providers
      for (const origin of old.origins) {
        if (old.fallbacks.has(origin)) continue
        carried.add(origin)
        providers.add(origin)
        if (old.noCar.has(origin)) providers.noCar.add(origin)
        if (old.carRefused.has(origin)) providers.carRefused.add(origin)
      }
    }
    this.#remember(key, providers)
    void this.#lookup(root, providers, carried)
    return providers
  }

  /** Keep a root's provider list, and drop the oldest list past {@link MAX_ROOTS}. */
  #remember(key: string, providers: Providers, at = Date.now()): void {
    this.#providers.delete(key)
    this.#providers.set(key, { providers, at })
    for (const oldest of this.#providers.keys()) {
      if (this.#providers.size <= MAX_ROOTS) break
      this.#providers.delete(oldest)
    }
  }

  /**
   * Record providers found outside the network, such as by the page before
   * the service worker started.
   *
   * @param root - The root CID.
   * @param listed - The gateway origins, best first.
   * @param complete - Whether the page's routers answered in full, so an empty list means that no gateway is listed.
   */
  seed(root: CID, listed: readonly string[], complete = false): void {
    const origins = this.#usable(listed)
    const key = root.toString()
    const known = this.#providers.get(key)
    if (origins.length === 0) {
      // The page's routers answered and listed no gateway. The worker's own lookup would hear
      // the same, so the first request goes to the fallbacks without it.
      if (!complete || known != null || this.#options.fallbacks == null) return
      if (this.#options.fallbacks.length === 0) return
      const none = new Providers()
      none.finish(this.#options.fallbacks)
      // The list goes stale after a few seconds, not after the usual ten minutes.
      this.#remember(
        key,
        none,
        Date.now() - PROVIDERS_FRESH_MS + EMPTY_SEED_FRESH_MS
      )
      return
    }
    if (known != null) {
      const before = known.providers.origins.length
      // A page can send any number of messages, so the list as a whole has a limit too.
      for (const origin of origins)
        if (known.providers.origins.length < MAX_PROVIDERS * 2) {
          if (
            !known.providers.done &&
            !known.providers.origins.includes(origin)
          )
            known.providers.seeded.add(origin)
          known.providers.add(origin)
        }
      // The whole list is saved, not only the new origins, which would replace what a lookup stored.
      if (known.providers.origins.length > before && known.providers.done)
        void this.#save(
          root,
          known.providers.origins.filter(
            (origin) => !known.providers.fallbacks.has(origin)
          )
        )
      return
    }
    const providers = new Providers()
    for (const origin of origins) providers.add(origin)
    providers.finish(this.#options.fallbacks)
    this.#remember(key, providers)
    void this.#save(root, origins)
  }

  /**
   * The gateway origins of a list that came from outside the worker: a page's
   * message, or the store, which page script can write. Only `https:`
   * origins pass, and `http:` ones when the network allows them, up to
   * {@link MAX_PROVIDERS}, the most a lookup takes.
   */
  #usable(listed: unknown): string[] {
    if (!Array.isArray(listed)) return []
    return listed
      .filter((origin): origin is string => {
        if (typeof origin !== 'string') return false
        try {
          const url = new URL(origin)
          return (
            url.origin === origin &&
            (url.protocol === 'https:' ||
              (url.protocol === 'http:' && this.#options.allowHttp === true))
          )
        } catch {
          return false
        }
      })
      .slice(0, MAX_PROVIDERS)
  }

  /**
   * Fill a provider list from the store and the routers.
   *
   * @param root - The root CID.
   * @param providers - The list to fill.
   * @param carried - Origins the list holds from an older answer. The stale ones from the store join them.
   */
  async #lookup(
    root: CID,
    providers: Providers,
    carried: Set<string>
  ): Promise<void> {
    const storeKey = `providers/${root}`
    const received: string[] = []
    try {
      const stored = await this.store?.get(storeKey)
      if (stored != null) {
        const saved = JSON.parse(
          new TextDecoder().decode(stored)
        ) as Partial<StoredProviders>
        // Page script can write the store. A time that is no number, or lies in the future,
        // makes the list expired, so it cannot stay fresh for good.
        const now = Date.now()
        const age =
          typeof saved.at === 'number' && saved.at <= now
            ? now - saved.at
            : Number.POSITIVE_INFINITY
        const origins = this.#usable(saved.origins)
        const fresh = age < PROVIDERS_FRESH_MS && origins.length > 0
        if (age < PROVIDERS_STALE_MS)
          for (const origin of origins) {
            if (!fresh && !providers.origins.includes(origin))
              carried.add(origin)
            providers.add(origin)
          }
        if (fresh) {
          providers.finish(this.#options.fallbacks)
          // A page may have added a provider while the store was read. It is stored with the list,
          // which keeps its time: nothing was asked of the routers.
          if (
            providers.seeded.size > 0 &&
            this.#providers.get(root.toString())?.providers === providers
          )
            void this.#save(
              root,
              [...origins, ...providers.seeded],
              saved.at as number
            )
          return
        }
      }
    } catch {
      // A store that fails is the same as an empty one.
    }
    let answered = false
    try {
      answered = await findProviders(root, {
        routers: this.#options.routers,
        fetch: this.#fetch,
        allowHttp: this.#options.allowHttp === true,
        onProvider: (origin) => {
          received.push(origin)
          providers.add(origin)
        },
      })
    } finally {
      providers.finish(this.#options.fallbacks)
      // An empty answer is not kept: the next request asks the routers again. Only what the routers
      // listed now is stored with a new time, so an origin they dropped expires with its old one.
      // The entry is touched only while it is still this list: seed() or a later call may have replaced it.
      const key = root.toString()
      const entry = this.#providers.get(key)
      const current = entry?.providers === providers
      // What the routers listed now, and what a page added while they were asked.
      const kept = [...new Set([...received, ...providers.seeded])]
      if (!current) {
        // A newer list has taken this one's place, in memory and in the store.
      } else if (kept.length === 0) {
        this.#providers.delete(key)
        // An empty answer is an answer: the stored list is out of date. A failure keeps it.
        if (answered) void this.store?.delete?.(storeKey).catch(() => undefined)
      } else {
        void this.#save(root, kept)
        const listed = new Set(kept)
        const withdrawn = (origin: string): boolean =>
          carried.has(origin) && !listed.has(origin)
        // An origin from an older answer that the routers no longer list would stay in front for
        // as long as the worker lives. Later requests get a list without it. Requests that are
        // open keep the list they started with.
        if (current && entry != null && providers.origins.some(withdrawn)) {
          const next = new Providers()
          for (const origin of providers.origins) {
            if (providers.fallbacks.has(origin) || withdrawn(origin)) continue
            next.add(origin)
            if (providers.noCar.has(origin)) next.noCar.add(origin)
            if (providers.carRefused.has(origin)) next.carRefused.add(origin)
          }
          next.proven = providers.proven
          next.finish(this.#options.fallbacks)
          this.#providers.set(key, { providers: next, at: entry.at })
        }
      }
    }
  }

  /** Store the origins the routers, or a page that asked them, listed just now. */
  async #save(
    root: CID,
    origins: readonly string[],
    at = Date.now()
  ): Promise<void> {
    const saved: StoredProviders = {
      at,
      origins: [...new Set(origins)].slice(0, MAX_PROVIDERS),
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
  /**
   * For a file, the first and last byte wanted. An open end is `undefined`.
   * A negative first byte counts from the end of the file.
   */
  bytes?: readonly [number, number | undefined] | undefined
  /**
   * Whether the path is a guess, such as a directory's `index.html`. One
   * provider's 404 then ends the plan, instead of every provider being asked
   * for a path that most likely does not exist.
   */
  guess?: boolean
}

/**
 * A provider answered a CAR request with 404. For a plan that guesses a
 * path, such as a directory's `index.html`, the walk goes on with single
 * blocks instead of asking every other provider the same thing.
 */
class PlanMiss extends Error {}

/**
 * Read a response body that must fit in `limit` bytes. A body that is
 * larger is cancelled, so a provider cannot fill the worker's memory with
 * an answer to a request for one block.
 *
 * @throws {RetrievalError} `unavailable` when the body is larger than `limit`.
 */
async function readLimited(
  response: Response,
  limit: number
): Promise<Uint8Array> {
  const tooLarge = (): RetrievalError =>
    new RetrievalError('unavailable', 'The provider sent a block too large')
  if (Number(response.headers.get('content-length') ?? 0) > limit) {
    await response.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  if (response.body == null) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > limit) {
      await reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    chunks.push(value)
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array
  const out = new Uint8Array(length)
  let filled = 0
  for (const chunk of chunks) {
    out.set(chunk, filled)
    filled += chunk.length
  }
  return out
}

/** An open CAR response and the provider it comes from. */
interface CarStream {
  origin: string
  blocks: AsyncGenerator<Block, void, undefined>
  /** Ends the provider's response. */
  abort: AbortController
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
    /** Counts failures. A failure can make an origin eligible that a scan under way has passed over. */
    let generation = 0
    let settled = false
    let lastError: unknown
    let onlyBadBlocks = true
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
          : onlyBadBlocks
            ? new RetrievalError(
                'bad-block',
                'Every provider returned bytes that do not match the CID',
                { cause: lastError }
              )
            : new RetrievalError(
                'unavailable',
                'Every provider failed to return the content',
                { cause: lastError }
              )
      )
    }
    const launch = async (): Promise<void> => {
      if (settled || exhausted) return
      clearTimeout(timer)
      const started = generation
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
        // A scan that began before a failure has not seen every origin. The scan the failure started decides.
        if (started !== generation) return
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
          if (!(error instanceof RetrievalError && error.code === 'bad-block'))
            onlyBadBlocks = false
          providers.demote(chosen)
          onFailure(chosen)
          // A failure can make another origin eligible, and a hedge may have found none a moment ago.
          exhausted = false
          generation++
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
  /**
   * Whether a provider answered a CAR request for a byte range with 400,
   * which the spec allows for a range past the end of the file.
   */
  rangeRefused = false
  /** Whether raw leaves go to the persistent store too. Cleared for a large file. */
  persistLeaves = true
  #stream: CarStream | undefined
  /** Origins that failed during this request. Each is tried once per request. */
  readonly #failed = new Set<string>()
  /** Origins that failed to serve a single block during this request. */
  readonly #rawFailed = new Set<string>()
  /** Origins that failed a CAR request during this request. None is asked for a CAR twice. */
  readonly #carFailed = new Set<string>()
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
    this.#dropStream()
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
    // Read-ahead comes first: its entry has to leave the window on every path, or the window
    // fills with finished requests and nothing new starts. It has looked in the store already.
    const ahead = this.#ahead.get(key)
    if (ahead != null) {
      this.#ahead.delete(key)
      this.#readAhead()
      // Another request may have brought the block while this one's read-ahead is still on its way.
      const early = this.#network.memory.get(key)
      if (early != null) return early
      try {
        return await ahead
      } catch {
        // A read-ahead that failed says nothing about the block: memory, the store, or the
        // open CAR may hold it by now, so the request goes on as if nothing had been started.
        this.signal.throwIfAborted()
      }
    }
    const cached = this.#network.memory.get(key)
    if (cached != null) return cached
    // A hash this gateway cannot check is refused before any provider is asked.
    if (!canVerify(cid))
      throw new RetrievalError(
        'unsupported',
        `The content uses a hash this gateway cannot check (0x${cid.multihash.code.toString(16)})`
      )
    const stored = await this.#stored(cid)
    if (stored != null) return stored
    this.signal.throwIfAborted()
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
      // A CAR that ends before the block costs its provider the plan, and one other provider gets it.
      for (
        let attempt = 0;
        attempt < 2 && (await this.#open(plan));
        attempt++
      ) {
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

  /**
   * A block from the persistent store, checked against its CID. Page script
   * on this origin can write the store, so a stored block is checked like
   * one off the network, and one that differs is removed.
   */
  async #stored(cid: CID): Promise<Uint8Array | undefined> {
    const key = blockKey(cid)
    const stored = await this.#network.store
      ?.get(`blocks/${key}`)
      .catch(() => undefined)
    if (stored == null) return undefined
    const intact = await verifyBlock(cid, stored).then(
      () => true,
      () => false
    )
    if (intact) {
      this.#network.memory.set(key, stored)
      return stored
    }
    void this.#network.store?.delete?.(`blocks/${key}`).catch(() => undefined)
    return undefined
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
        const { done, value } = await this.#next(stream)
        if (done === true) break
        await verifyBlock(value.cid, value.bytes)
        if (equalBytes(value.cid.multihash.bytes, cid.multihash.bytes)) {
          // The walk's CID decides what is stored. The provider's copy of it may name another codec.
          this.#keep(cid, value.bytes)
          stream.hits++
          return value.bytes
        }
        if (++stream.skipped > MAX_SKIPPED_BLOCKS) break
        // A block the walk did not ask for stays in memory, under its byte limit, and out of the
        // store. A provider could otherwise fill the origin's storage with blocks of its choosing.
        this.#network.memory.set(blockKey(value.cid), value.bytes)
      }
      // A stream that ends after it helped is spent. One that never helped is a provider to pass over.
      if (stream.hits === 0) {
        this.#failed.add(stream.origin)
        this.#carFailed.add(stream.origin)
      }
    } catch {
      this.signal.throwIfAborted()
      // A bad or broken stream costs this provider its turn, not the request. That holds for a block
      // with a hash this gateway cannot check too: `get` has refused such a CID already, so the walk
      // did not ask for this block, and another provider can still answer.
      this.#failed.add(stream.origin)
      this.#carFailed.add(stream.origin)
      this.#providers.demote(stream.origin)
    }
    this.#dropStream()
    return undefined
  }

  /** The next block of an open CAR. Fails when the provider sends nothing for {@link Network.carIdleMs}. */
  async #next(stream: CarStream): Promise<IteratorResult<Block, void>> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new RetrievalError('unavailable', 'The provider stopped sending')
          ),
        this.#network.carIdleMs
      )
    })
    const next = stream.blocks.next()
    // A late rejection of a stream that was given up on has no reader.
    next.catch(() => undefined)
    try {
      return await Promise.race([next, idle])
    } finally {
      clearTimeout(timer)
    }
  }

  #dropStream(): void {
    const stream = this.#stream
    this.#stream = undefined
    if (stream == null) return
    stream.abort.abort()
    // A stalled read never returns, so the generator is not waited for.
    void stream.blocks.return().catch(() => undefined)
  }

  /** Open the CAR of a plan on the first provider that answers with one. */
  async #open(plan: Plan): Promise<boolean> {
    this.#dropStream()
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
          this.#carFailed.has(origin) ||
          this.#fallbackWaits(origin),
        async (origin, signal) => {
          // The stream's own switch: it ends a response that stalls after its headers.
          const abort = new AbortController()
          let response: Response
          try {
            response = await this.#network.fetch(
              `${origin}/ipfs/${plan.cid}${path}${query}`,
              {
                headers: {
                  Accept: 'application/vnd.ipld.car;version=1;order=dfs;dups=y',
                },
                signal: AbortSignal.any([signal, abort.signal]),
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
            if (response.status === 400 && plan.bytes != null)
              this.rangeRefused = true
            // A missing path, a slow server, and a busy one say nothing about CAR support. Neither does
            // a 400 for a byte range, which the spec allows when the range lies past the file's end.
            // Other refusals may.
            if (
              response.status === 501 ||
              (response.status >= 400 &&
                response.status < 500 &&
                response.status !== 408 &&
                response.status !== 429 &&
                !(response.status === 400 && plan.bytes != null))
            )
              this.#providers.carRefused.add(origin)
            throw new RetrievalError(
              'unavailable',
              `The provider answered ${response.status}`
            )
          }
          this.#providers.carRefused.delete(origin)
          return { body: response.body, abort }
        },
        (error) => error instanceof PlanMiss && plan.guess === true,
        (origin) => {
          this.#carFailed.add(origin)
          // A provider that refuses CARs may still serve blocks, so it stays a listed provider that has not failed.
          if (
            !this.#providers.carRefused.has(origin) &&
            !this.#providers.noCar.has(origin)
          )
            this.#failed.add(origin)
        }
      )
      this.#stream = {
        origin,
        blocks: readCar(value.body),
        abort: value.abort,
        skipped: 0,
        hits: 0,
      }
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

  /**
   * Whether a provider is passed over for single blocks: it failed to serve
   * one during this request, and another origin has not. Asking it first
   * for every later block would cost a hedge wait each time it hangs. When
   * every origin has failed once, all of them are asked again.
   */
  #rawSpent(origin: string): boolean {
    return (
      this.#rawFailed.has(origin) &&
      this.#providers.origins.some((other) => !this.#rawFailed.has(other))
    )
  }

  /**
   * One block with `?format=raw`, from the first provider that returns the
   * right bytes. Retrievals that want the same block share one request. It
   * runs under a signal of its own and stops when the last of them has gone.
   */
  #raw(cid: CID): Promise<Uint8Array> {
    const key = blockKey(cid)
    let shared = this.#network.inflight.get(key)
    if (shared == null) {
      const controller = new AbortController()
      const promise = firstSuccess(
        this.#providers,
        controller.signal,
        (origin) => this.#fallbackWaits(origin) || this.#rawSpent(origin),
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
          const bytes = await readLimited(response, MAX_SECTION_BYTES)
          await verifyBlock(cid, bytes)
          // It serves blocks and refused a CAR, so it gets no further CAR request.
          if (this.#providers.carRefused.delete(origin))
            this.#providers.noCar.add(origin)
          return bytes
        },
        undefined,
        (origin) => {
          this.#rawFailed.add(origin)
          // It refused a CAR and now a block too, so this request asks it for nothing more.
          if (this.#providers.carRefused.has(origin)) this.#failed.add(origin)
        }
      )
        .then(({ value }) => {
          this.#keep(cid, value)
          return value
        })
        .finally(() => {
          if (this.#network.inflight.get(key)?.promise === promise)
            this.#network.inflight.delete(key)
        })
      // Every reader may have left before the request settles.
      promise.catch(() => undefined)
      shared = { promise, controller, readers: 0 }
      this.#network.inflight.set(key, shared)
    }
    const request = shared
    request.readers++
    const { signal } = this
    return new Promise<Uint8Array>((resolve, reject) => {
      const onAbort = (): void => {
        if (--request.readers === 0) {
          // The entry goes at once, so a retrieval that starts now opens a request of its own.
          if (this.#network.inflight.get(key) === request)
            this.#network.inflight.delete(key)
          request.controller.abort(signal.reason)
        }
        reject(signal.reason)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      request.promise.then(
        (bytes) => {
          signal.removeEventListener('abort', onAbort)
          resolve(bytes)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  /** Start raw requests for the blocks the walk asks for next, up to {@link READ_AHEAD} at a time. */
  #readAhead(): void {
    if (this.#stream != null || this.signal.aborted) return
    while (this.#ahead.size < READ_AHEAD) {
      const cid = this.#upcoming.shift()
      if (cid == null) return
      const key = blockKey(cid)
      if (inlineBytes(cid) != null || this.#ahead.has(key)) continue
      if (this.#network.memory.get(key) != null) continue
      // `get` refuses a hash this gateway cannot check, so no provider is asked for such a block.
      if (!canVerify(cid)) continue
      // A block the store holds, as after a restart of the worker, is not fetched again.
      const request = this.#stored(cid).then(
        (stored) => stored ?? this.#raw(cid)
      )
      // The walk reads the rejection when it reaches this block.
      request.catch(() => undefined)
      this.#ahead.set(key, request)
    }
  }
}
