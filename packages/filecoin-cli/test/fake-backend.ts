/**
 * A fake storage backend and job context for put and delete tests, shared
 * by the plain and encrypted put tests.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import * as Piece from '@filoz/synapse-core/piece'
import type { Commit } from '@filoz/synapse-core/sp'
import type { Hex } from 'viem'
import { openDatabase } from '../src/state/db.ts'
import type { JobContext } from '../src/storage/jobs.ts'
import type { CommittedPiece, StorageBackend } from '../src/storage/types.ts'
import { tempDir } from './helpers.ts'

export const TX = `0x${'aa'.repeat(32)}` as Hex
export const PAYER: Hex = '0x00000000000000000000000000000000000000aa'

/** Options for {@link fakeBackend}. */
export type FakeOptions = {
  existingDataSet?: boolean
  stored?: boolean
  /** The payer cannot afford the upload. */
  unfunded?: boolean
  /** The first commit wait fails, as if the connection dropped. */
  failWaitOnce?: boolean
  /** The first submission fails before reaching the provider. */
  failSubmitOnce?: boolean
  /** The first removal transaction reverts. */
  revertOnce?: boolean
  /** The first streamed upload fails after reading its body. */
  failUploadOnce?: boolean
  /** Providers that can hold the second copy, in the order they answer. */
  secondaryProviders?: bigint[]
  /** This many pulls fail before one succeeds. */
  failPulls?: number
  /** On-chain state of pieces by `dataSetId/pieceId`; default `live`. */
  pieces?: Record<string, 'live' | 'scheduled' | 'removed'>
  /** Keep the bytes of each streamed upload in `calls.bodies`. */
  keepBodies?: boolean
}

/**
 * A storage backend that records calls and simulates FWSS: a submitted
 * commit lands under its nonce unless it is rejected, and `findCommit` reads
 * that record the way `clientNonces` does.
 */
export function fakeBackend(options: FakeOptions = {}) {
  const calls = {
    select: [] as unknown[],
    upload: 0,
    /** PieceCIDs of the streamed uploads, in order. */
    streamed: [] as string[],
    /** Bytes of each streamed upload, with `keepBodies`. */
    bodies: [] as Uint8Array[],
    /** Piece metadata of each signed commit. */
    pieceMetadata: [] as unknown[],
    sign: 0,
    submitted: [] as Hex[],
    commits: [] as Commit[],
    find: 0,
    wait: 0,
    remove: 0,
    /** Placements of each quote, by provider ID. */
    quotes: [] as bigint[][],
    /** Provider IDs each secondary selection excluded. */
    excluded: [] as bigint[][],
    pulls: [] as { serviceURL: string; sourceUrl: string; extraData: Hex }[],
    /** Removals scheduled, as `dataSetId/pieceId`. */
    removals: [] as string[],
    /** Pieces read on chain before a removal, as `dataSetId/pieceId`. */
    states: [] as string[],
  }
  const pieces = new Map(Object.entries(options.pieces ?? {}))
  const landed = new Map<string, CommittedPiece>()
  const once = { ...options }
  const backend: StorageBackend = {
    listDataSets: () => Promise.resolve([]),
    selectPlacement(opts) {
      calls.select.push(opts.metadata)
      return Promise.resolve({
        providerId: 7n,
        serviceURL: 'https://sp.example',
        payee: `0x${'7'.padStart(40, '0')}` as Hex,
        ...(options.existingDataSet
          ? { dataSetId: 42n, clientDataSetId: 9n }
          : {}),
      })
    },
    selectSecondaryPlacement({ excludeProviderIds }) {
      calls.excluded.push(excludeProviderIds)
      const id = (options.secondaryProviders ?? []).find(
        (candidate) => !excludeProviderIds.includes(candidate)
      )
      return Promise.resolve(
        id == null
          ? undefined
          : {
              providerId: id,
              serviceURL: `https://sp${id}.example`,
              payee: `0x${id.toString(16).padStart(40, '0')}` as Hex,
            }
      )
    },
    pullPiece({ serviceURL, commit, sourceUrl }) {
      calls.pulls.push({ serviceURL, sourceUrl, extraData: commit.extraData })
      if ((once.failPulls ?? 0) > 0) {
        once.failPulls = (once.failPulls ?? 0) - 1
        return Promise.reject(new Error('pull failed'))
      }
      return Promise.resolve()
    },
    quote: ({ placements }) => {
      calls.quotes.push(placements.map((placement) => placement.providerId))
      // A new data set costs 120 a month and locks 620; an existing one 1.
      const copies = placements.map((placement) => {
        const isNew = placement.dataSetId == null
        return {
          providerId: placement.providerId,
          ...(isNew ? {} : { dataSetId: placement.dataSetId }),
          rateIncreasePerMonth: isNew ? 120n : 1n,
          dataSetRatePerMonth: 121n,
          lockup: isNew ? 620n : 1n,
          reserveLockup: isNew ? 500n : 0n,
        }
      })
      return Promise.resolve({
        ready: !options.unfunded,
        depositNeeded: options.unfunded ? 10n ** 18n : 0n,
        needsApproval: false,
        copies,
        rateIncreasePerMonth: copies.reduce(
          (sum, copy) => sum + copy.rateIncreasePerMonth,
          0n
        ),
        ratePerMonth: 123n,
        lockup: 456n,
        burnRatePerMonthAfter: 1000n,
        availableFundsAfter: 2000n,
        runwayDaysAfter: 47,
        fundingUrl:
          'https://pay.example/console/setup?network=calibration&approval=unlimited',
      })
    },
    hasPiece: () => Promise.resolve(options.stored ?? false),
    upload() {
      calls.upload++
      return Promise.resolve()
    },
    async uploadStream({ data, size }) {
      calls.upload++
      let length = 0
      const hasher = Piece.hasher()
      const chunks: Uint8Array[] = []
      for await (const chunk of data) {
        hasher.write(chunk)
        length += chunk.length
        if (options.keepBodies) chunks.push(chunk)
      }
      if (options.keepBodies) calls.bodies.push(Buffer.concat(chunks))
      assert.equal(length, size)
      const pieceCid = hasher.finalize().toString()
      calls.streamed.push(pieceCid)
      if (once.failUploadOnce) {
        once.failUploadOnce = false
        throw new Error('connection reset')
      }
      return { pieceCid }
    },
    signCommit({ placement, pieceCid, metadata, pieceMetadata }) {
      calls.sign++
      calls.pieceMetadata.push(pieceMetadata)
      const signed = {
        nonce: String(calls.sign),
        payer: PAYER,
        pieces: [{ pieceCid, metadata: pieceMetadata }],
        extraData: `0x0${calls.sign}` as Hex,
      }
      const commit: Commit =
        placement.dataSetId == null
          ? {
              ...signed,
              kind: 'createDataSetAndAddPieces',
              clientDataSetId: '77',
              payee: placement.payee,
              metadata,
              cdn: false,
            }
          : {
              ...signed,
              kind: 'addPieces',
              dataSetId: placement.dataSetId.toString(),
              clientDataSetId: String(placement.clientDataSetId),
            }
      return Promise.resolve(commit)
    },
    submitCommit({ commit }) {
      calls.submitted.push(commit.extraData)
      calls.commits.push(commit)
      if (once.failSubmitOnce) {
        once.failSubmitOnce = false
        return Promise.reject(new Error('connect ECONNREFUSED'))
      }
      landed.set(commit.nonce, {
        dataSetId: commit.kind === 'addPieces' ? 42n : 100n,
        pieceId: 5n,
      })
      return Promise.resolve({ transactionHash: TX })
    },
    findCommit({ commit }) {
      calls.find++
      return Promise.resolve(landed.get(commit.nonce))
    },
    waitForCommit({ commit }) {
      calls.wait++
      const { nonce } = commit
      if (once.failWaitOnce) {
        once.failWaitOnce = false
        return Promise.reject(new Error('connection reset'))
      }
      const piece = landed.get(nonce)
      if (!piece)
        return Promise.reject(new Error(`nothing landed for ${nonce}`))
      return Promise.resolve(piece)
    },
    pieceState({ dataSetId, pieceId }) {
      const key = `${dataSetId}/${pieceId}`
      calls.states.push(key)
      return Promise.resolve({
        payer: PAYER,
        state: pieces.get(key) ?? 'live',
      })
    },
    schedulePieceRemoval({ dataSetId, pieceId }) {
      calls.remove++
      calls.removals.push(`${dataSetId}/${pieceId}`)
      return Promise.resolve({ transactionHash: TX })
    },
    waitForRemoval({ dataSetId, pieceId }) {
      if (once.revertOnce) {
        once.revertOnce = false
        return Promise.resolve({ scheduled: false })
      }
      pieces.set(`${dataSetId}/${pieceId}`, 'scheduled')
      return Promise.resolve({ scheduled: true })
    },
  }
  return { backend, calls, landed }
}

/** Build a job context over a fresh database. */
export async function context(
  backend: StorageBackend
): Promise<JobContext & { root: string; started: string[] }> {
  const root = await tempDir()
  const started: string[] = []
  return {
    root,
    started,
    db: openDatabase(join(root, 'state')),
    backend,
    chainId: 314159,
    payer: PAYER,
    apiUrl: 'https://api.example',
    stagingDir: (id) => join(root, 'state', 'staging', id),
    onOperation: (op) => started.push(op.id),
  }
}
