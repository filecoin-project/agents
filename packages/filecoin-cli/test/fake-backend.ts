/**
 * A fake storage backend and job context for put and delete tests, shared
 * by the plain and encrypted put tests.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { DataSetInfo } from '@filecoin-project/encryption/group-key'
import * as Piece from '@filoz/synapse-core/piece'
import type { Commit } from '@filoz/synapse-core/sp'
import { CliError } from 'clipact'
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
  /** The payer has funds but has not approved Warm Storage. */
  unapproved?: boolean
  /** The first commit wait fails, as if the connection dropped. */
  failWaitOnce?: boolean
  /** The first submission lands on chain but its response is lost. */
  loseResponseOnce?: boolean
  /** The first submission fails before reaching the provider. */
  failSubmitOnce?: boolean
  /** The first commit transaction is reported as failed. */
  rejectOnce?: boolean
  /** The first removal transaction reverts. */
  revertOnce?: boolean
  /** The first streamed upload fails after reading its body. */
  failUploadOnce?: boolean
  /** Providers that can hold the second copy, in the order they answer. */
  secondaryProviders?: bigint[]
  /** This many pulls fail before one succeeds. */
  failPulls?: number
  /** The commit wait with this 1-based index fails, as if it dropped. */
  failWaitAt?: number
  /** On-chain state of pieces by `dataSetId/pieceId`; default `live`. */
  pieces?: Record<string, 'live' | 'scheduled' | 'removed'>
  /** Payer of every data set on chain; default the context's payer. */
  dataSetPayer?: Hex
  /** First-copy providers chosen by each selection, in order; default 7. */
  primaryIds?: bigint[]
  /** The first quote reports the payer short of funds. */
  unfundedOnce?: boolean
  /** The payer's data sets, as `listDataSets` returns them. */
  dataSets?: DataSetInfo[]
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
    listDataSets: () => Promise.resolve(options.dataSets ?? []),
    selectPlacement(opts) {
      calls.select.push(opts.metadata)
      const id = options.primaryIds?.[calls.select.length - 1] ?? 7n
      return Promise.resolve({
        providerId: id,
        serviceURL:
          id === 7n ? 'https://sp.example' : `https://sp${id}.example`,
        payee: `0x${id.toString(16).padStart(40, '0')}` as Hex,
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
      const short = once.unfundedOnce ?? false
      once.unfundedOnce = false
      return Promise.resolve({
        ready: !(options.unfunded || options.unapproved || short),
        depositNeeded: options.unfunded ? 10n ** 18n : 0n,
        needsApproval: options.unapproved ?? false,
        ratePerMonth: 123n,
        lockup: 456n,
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
      if (once.loseResponseOnce) {
        once.loseResponseOnce = false
        return Promise.reject(new Error('socket hang up'))
      }
      return Promise.resolve({ transactionHash: TX })
    },
    findCommit({ commit }) {
      calls.find++
      return Promise.resolve(landed.get(commit.nonce))
    },
    waitForCommit({ commit }) {
      calls.wait++
      const { nonce } = commit
      if (calls.wait === options.failWaitAt) {
        return Promise.reject(new Error('connection reset'))
      }
      if (once.failWaitOnce) {
        once.failWaitOnce = false
        return Promise.reject(new Error('connection reset'))
      }
      if (once.rejectOnce) {
        once.rejectOnce = false
        landed.delete(nonce)
        return Promise.reject(
          new CliError({ code: 'commit_rejected', message: 'failed' })
        )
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
        payer: options.dataSetPayer ?? PAYER,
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
  return { backend, calls }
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
    chainId: '314159',
    payer: PAYER,
    apiUrl: 'https://api.example',
    stagingDir: (id) => join(root, 'state', 'staging', id),
    onOperation: (op) => started.push(op.id),
  }
}
