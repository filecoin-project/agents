import type { EnvelopeHeader } from '@filecoin-project/encryption/envelope'
import { createShare } from '@filecoin-project/encryption/share'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError, defineHandler } from 'clipact'
import { CID } from 'multiformats/cid'
import type { App } from '../app.ts'
import { type GetGrants, grantsForGet } from '../auth/grants.ts'
import { share } from '../commands/share.ts'
import { ErrorCodes, notFound, safeToEcho } from '../errors.ts'
import type { Resource } from '../state/resources.ts'
import { noopStaged, OutOfOrder, readRootFilePrefix } from '../storage/dag.ts'
import { decryptFailure, verifyEnvelopePrefix } from '../storage/decrypt.ts'
import { getPiece } from '../storage/piece-decrypt.ts'
import { getUrl, providerIpfsUrl, providerPieceUrl } from '../storage/urls.ts'
import {
  appFor,
  findResource,
  findResourceByCid,
  type LocalResourceMatch,
} from './context.ts'

/** Error for a non-file root (folder or symlink) passed to `filecoin share`. */
function notEncryptedRoot(): CliError {
  return new CliError({
    code: ErrorCodes.decryptFailed,
    message: "Can't share: This upload is not encrypted.",
    details: { reason: 'not-encrypted' },
  })
}

/**
 * Look up a managed resource for `share` under the current account scope.
 * Checks exact ref/CID first, then normalizes CIDv0 spellings to CIDv1 so an
 * equivalent CIDv0 still hits the managed `/public` fallback.
 */
function localResource(
  app: App,
  target: string
): LocalResourceMatch | undefined {
  if (target.startsWith('res_') && safeToEcho(target)) {
    return { resource: findResource(app, target), byPieceCid: false }
  }
  return findResourceByCid(app, target)
}

/**
 * Verify a piece against its PieceCID, authenticate chunk 0 of its encrypted
 * root file, and return the CAR's root CID and authenticated labels. Used for
 * bare PieceCIDs (whose root CID is not known locally) and as a fallback when
 * a managed resource's stored CAR is not in depth-first order.
 */
async function readPieceLabels(options: {
  url: string
  pieceCid: string
  rootCid?: string | undefined
  diskFirst?: boolean | undefined
  notFile?: (() => Error) | undefined
  grants: GetGrants
  app: App
  notFound?: (() => CliError) | undefined
  signal?: AbortSignal | undefined
}): Promise<{ rootCid: string; labels: EnvelopeHeader['labels'] }> {
  let verified: EnvelopeHeader['labels'] | undefined
  const piece = await getPiece({
    url: options.url,
    pieceCid: options.pieceCid,
    overwrite: false,
    stagingDir: options.app.stagingDir('share'),
    diskFirst: options.diskFirst,
    rootCid: options.rootCid,
    notFile: options.notFile,
    decrypt: {
      mode: 'require',
      open: async (envelope) => {
        const labels = await verifyEnvelopePrefix({
          envelope,
          grants: options.grants,
          network: options.app.network,
          drainRest: true,
          signal: options.signal,
        })
        return noopStaged(() => {
          verified = labels
        })
      },
    },
    ...(options.notFound ? { notFound: options.notFound } : {}),
    signal: options.signal,
  })
  if (!('decrypted' in piece) || !verified) {
    throw new Error('Piece verification ended without envelope labels.')
  }
  return { rootCid: piece.rootCid, labels: verified }
}

/**
 * Read and authenticate the envelope prefix of a managed resource from its
 * `/public/<pieceCid>` URL, stopping after chunk 0 when the CAR is in
 * depth-first order (as `put` stores it) and falling back to full-piece
 * verification if blocks are out of order.
 */
async function readManagedPieceLabels(
  resource: Resource,
  rootCid: string,
  grants: GetGrants,
  app: App,
  signal: AbortSignal | undefined
): Promise<EnvelopeHeader['labels']> {
  const url = providerPieceUrl(resource)
  const missing = () =>
    notFound(`The provider does not have ${resource.pieceCid}.`)
  try {
    const { value } = await readRootFilePrefix({
      url,
      rootCid,
      requireCarType: false,
      notFound: missing,
      read: (envelope) =>
        verifyEnvelopePrefix({
          envelope,
          grants,
          network: app.network,
          signal,
        }),
      signal,
    })
    return value
  } catch (error) {
    if (!(error instanceof OutOfOrder)) throw error
    // Prefix walk already proved the CAR is out of order: download once to
    // staging instead of retrying a streaming pass.
    const { labels } = await readPieceLabels({
      url,
      pieceCid: resource.pieceCid,
      rootCid,
      diskFirst: true,
      grants,
      app,
      notFound: missing,
      signal,
    })
    return labels
  }
}

/**
 * Create a `#v1/` share link for an encrypted upload.
 *
 * Checks the session's Grants first, verifies the outer CAR blocks against the
 * encrypted root CID and authenticates FEE chunk 0 with the sender's key
 * (stopping the download after the prefix), and then wraps the upload's piece
 * key to a fresh throwaway key. For a managed resource whose `/ipfs` root is
 * not indexed by Curio yet, falls back to the provider's `/public/<pieceCid>`
 * stream.
 *
 * @see ../../../../docs/filecoin/encryption.md#share-links-open-one-upload
 */
export default defineHandler(share, async (ctx) => {
  const { input } = ctx
  const app = await appFor(ctx)
  const grants = await grantsForGet(app, 'share')
  const { target } = input
  const match = localResource(app, target)
  const resource = match?.resource

  let rootCid: string
  let labels: EnvelopeHeader['labels']

  if (resource) {
    if (!resource.encrypted || !resource.rootCid) {
      throw new CliError({
        code: ErrorCodes.decryptFailed,
        message: `Can't share: ${resource.ref} is not an encrypted upload.`,
        details: { reason: 'not-encrypted' },
      })
    }
    rootCid = CID.parse(resource.rootCid).toV1().toString()
    if (match.byPieceCid) {
      labels = await readManagedPieceLabels(
        resource,
        rootCid,
        grants,
        app,
        ctx.signal
      )
    } else {
      try {
        const { value } = await readRootFilePrefix({
          url: providerIpfsUrl(resource),
          rootCid,
          requireCarType: true,
          notFound: () =>
            notFound(`The provider has not indexed ${rootCid} yet.`),
          read: (envelope) =>
            verifyEnvelopePrefix({
              envelope,
              grants,
              network: app.network,
              signal: ctx.signal,
            }),
          signal: ctx.signal,
        })
        labels = value
      } catch (error) {
        if (error instanceof CliError && error.code === ErrorCodes.notFound) {
          labels = await readManagedPieceLabels(
            resource,
            rootCid,
            grants,
            app,
            ctx.signal
          )
        } else {
          throw error
        }
      }
    }
  } else {
    const pieceCid = Piece.tryFrom(target)?.toString()
    if (pieceCid) {
      ;({ rootCid, labels } = await readPieceLabels({
        url: getUrl(app.apiUrl, app.network, pieceCid),
        pieceCid,
        notFile: notEncryptedRoot,
        grants,
        app,
        signal: ctx.signal,
      }))
    } else {
      try {
        rootCid = CID.parse(target).toV1().toString()
      } catch {
        throw notFound(
          safeToEcho(target)
            ? `No managed resource, PieceCID, or CID ${target}.`
            : 'No managed resource, PieceCID, or CID matches that target.',
          {
            by: 'agent',
            command: 'filecoin ls',
            description: "List the wallet's stored pieces and their refs",
          }
        )
      }
      const { value } = await readRootFilePrefix({
        url: getUrl(app.apiUrl, app.network, rootCid),
        rootCid,
        requireCarType: true,
        notFound: () => notFound(`No provider serves ${rootCid}.`),
        notFile: notEncryptedRoot,
        read: (envelope) =>
          verifyEnvelopePrefix({
            envelope,
            grants,
            network: app.network,
            signal: ctx.signal,
          }),
        signal: ctx.signal,
      })
      labels = value
    }
  }

  const mode = input.restricted ? 'restricted' : 'open'
  try {
    const created = await createShare({
      sender: { session: grants.session },
      rootCid: CID.parse(rootCid),
      labels,
      mode,
      viewer: input.viewerUrl,
    })
    const group = labels['foc/group']
    return ctx.ok({
      network: app.network,
      url: created.link,
      mode,
      rootCid,
      ...(group == null ? {} : { group }),
      ...(created.accessKey ? { accessKey: created.accessKey } : {}),
      ...(resource ? { ref: resource.ref } : {}),
    })
  } catch (error) {
    throw decryptFailure(error, {
      key: { kind: 'grants', grants, network: app.network },
      command: 'share',
    })
  }
})
