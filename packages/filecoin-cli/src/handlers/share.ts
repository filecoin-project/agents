import type { EnvelopeHeader } from '@filecoin-project/encryption/envelope'
import { createShare } from '@filecoin-project/encryption/share'
import { parseCid, toCidV1 } from '@filecoin-project/unixfs/cid'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError, defineHandler } from 'clipact'
import type { App } from '../app.ts'
import { type GetGrants, grantsForGet } from '../auth/grants.ts'
import { share } from '../commands/share.ts'
import { ErrorCodes, notFound } from '../errors.ts'
import type { Resource } from '../state/resources.ts'
import { OutOfOrder, readRootFilePrefix } from '../storage/dag-root.ts'
import { decryptFailure, verifyEnvelopePrefix } from '../storage/decrypt.ts'
import { readPiecePrefix } from '../storage/piece-decrypt.ts'
import { getUrl, providerIpfsUrl, providerPieceUrl } from '../storage/urls.ts'
import { appFor, localResource, unknownTarget } from './context.ts'

/** Error for a non-file root (folder or symlink) passed to `filecoin share`. */
function notEncryptedRoot(): CliError {
  return new CliError({
    code: ErrorCodes.decryptFailed,
    message: "Can't share: This upload is not encrypted.",
    details: { reason: 'not-encrypted' },
  })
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
  notFile?: (() => Error) | undefined
  grants: GetGrants
  app: App
  notFound?: (() => CliError) | undefined
  signal?: AbortSignal | undefined
}): Promise<{ rootCid: string; labels: EnvelopeHeader['labels'] }> {
  const { value, rootCid } = await readPiecePrefix({
    url: options.url,
    pieceCid: options.pieceCid,
    stagingDir: options.app.stagingDir('share'),
    rootCid: options.rootCid,
    notFile: options.notFile,
    read: (envelope) =>
      verifyEnvelopePrefix({
        envelope,
        grants: options.grants,
        network: options.app.network,
        signal: options.signal,
      }),
    ...(options.notFound ? { notFound: options.notFound } : {}),
    signal: options.signal,
  })
  return { rootCid, labels: value }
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
    const { labels } = await readPieceLabels({
      url,
      pieceCid: resource.pieceCid,
      rootCid,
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
  const match = localResource(app, target, { requireCredentials: true })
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
    rootCid = toCidV1(parseCid(resource.rootCid)).toString()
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
        rootCid = toCidV1(parseCid(target)).toString()
      } catch {
        throw unknownTarget(target)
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
      rootCid: parseCid(rootCid),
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
