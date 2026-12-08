import { resolve } from 'node:path'
import { ShareLinkError } from '@filecoin-project/encryption/errors'
import {
  looksLikeShareLink,
  type ParsedShare,
  parseShareLink,
  shareKey,
  shareOwner,
} from '@filecoin-project/encryption/share'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError, defineHandler } from 'clipact'
import { CID } from 'multiformats/cid'
import type { Hex } from 'viem'
import type { App } from '../app.ts'
import { type GetGrants, grantsForGet } from '../auth/grants.ts'
import { resolveCredentials } from '../auth/session.ts'
import { get } from '../commands/get.ts'
import { ErrorCodes, invalidInput, notFound, safeToEcho } from '../errors.ts'
import type { Resource } from '../state/resources.ts'
import { type DecryptRoot, downloadDag } from '../storage/dag.ts'
import { decryptTo, shareLinkError } from '../storage/decrypt.ts'
import { claimOutput } from '../storage/files.ts'
import { getPiece } from '../storage/piece-decrypt.ts'
import { getUrl, providerIpfsUrl, providerPieceUrl } from '../storage/urls.ts'
import {
  appFor,
  findResource,
  findResourceByCid,
  type LocalResourceMatch,
} from './context.ts'

/** Seconds to wait before retrying a root Curio has not indexed yet. */
const INDEX_RETRY_SECONDS = 60

/** Whether a 404 URL looks like a storage provider's Curio `/ipfs/` endpoint. */
function isProviderIpfs404(url: string, redirected: boolean): boolean {
  if (!redirected) return false
  try {
    return new URL(url).pathname.includes('/ipfs/')
  } catch {
    return false
  }
}

/**
 * The managed resource a target names: a ref, or a PieceCID or root CID in
 * local state. A CID is looked up only with credentials, since local state
 * is per account; without them, `get` resolves it through filecoin-api.
 */
function localResource(
  app: App,
  target: string
): LocalResourceMatch | undefined {
  if (target.startsWith('res_') && safeToEcho(target)) {
    return { resource: findResource(app, target), byPieceCid: false }
  }
  if (!resolveCredentials(app)) return undefined
  return findResourceByCid(app, target)
}

/** A retryable `not_found` for a root Curio has not indexed yet. */
function notIndexed(
  resource: Resource,
  target: string,
  decrypt: boolean,
  fromInput = false
): CliError {
  const flag = decrypt ? '' : ' --no-decrypt'
  const inputNote =
    resource.encrypted && decrypt && fromInput
      ? ' (pass the same --grant flag or keep FILECOIN_GRANT set)'
      : ''
  return new CliError({
    code: ErrorCodes.notFound,
    message: `The provider has not indexed ${resource.rootCid} yet. Curio serves /ipfs a few minutes after the commit.`,
    retryable: true,
    retryAfterSeconds: INDEX_RETRY_SECONDS,
    next: [
      {
        by: 'agent',
        command: `filecoin get ${target}${flag}`,
        description: `Retry in a minute${inputNote}`,
      },
      {
        by: 'agent',
        command: `filecoin get ${resource.pieceCid}${flag}`,
        description:
          resource.encrypted && decrypt
            ? `Download the stored piece instead, checked by PieceCID, and decrypt it${inputNote}`
            : 'Download the stored CAR instead, checked by PieceCID',
      },
    ],
  })
}

/**
 * How `get` decrypts a root that is an encrypted upload: into `--output`, or
 * into `./<name>` with the name the decryption reveals. `grants` is called
 * once the walk finds an envelope; with `require`, the caller has already
 * checked that the session holds Grants.
 */
function decryptRoot(
  mode: DecryptRoot['mode'],
  grants: () => Promise<GetGrants>,
  options: {
    app: App
    output: string | undefined
    signal: AbortSignal | undefined
  }
): DecryptRoot {
  return {
    mode,
    open: async (envelope) =>
      decryptTo({
        envelope,
        key: {
          kind: 'grants',
          grants: await grants(),
          network: options.app.network,
        },
        output: options.output,
        signal: options.signal,
      }),
  }
}

/** What `get` reports for a download that was decrypted. */
function decryptedFields(dag: {
  kind: 'file' | 'folder'
  files: number
  encrypted?: true
}) {
  return {
    ...(dag.kind === 'folder' ? { files: dag.files } : {}),
    ...(dag.encrypted ? { encrypted: true as const } : {}),
  }
}

/**
 * Retrieve and verify a target. What the target names decides what `get`
 * returns:
 *
 * - A PieceCID gets the exact stored bytes, checked against the PieceCID,
 *   from Curio `/public`. For a file or folder stored as a CAR, that is the CAR.
 * - A root CID, or the ref of a resource with one, gets the extracted file or
 *   folder from Curio `/ipfs`, checked block by block as it streams.
 * - A ref of a raw file gets its bytes from `/public`.
 *
 * Whichever names an encrypted upload, `get` decrypts it with the session's
 * Grants into the file or folder that was encrypted: a root as it streams,
 * a PieceCID once the piece matched it. `--no-decrypt` keeps the
 * ciphertext, as `encrypted.fee` or the stored CAR.
 *
 * Managed resources come from local state and their first copy's provider.
 * Any other CID resolves through filecoin-api `/get/{cid}`, which redirects
 * to a provider.
 *
 * @see ../../../../docs/filecoin/architecture.md#the-get-flow
 */
export default defineHandler(get, async (ctx) => {
  const { input } = ctx
  const app = await appFor(ctx)
  const { target } = input

  // Parse share targets before `localResource`, which calls
  // `resolveCredentials` and can throw `login_pending`.
  if (looksLikeShareLink(target)) {
    let parsed: ParsedShare
    try {
      parsed = parseShareLink(target)
    } catch (error) {
      if (error instanceof ShareLinkError) {
        throw shareLinkError(error, 'target')
      }
      throw error
    }
    if (!input.decrypt) {
      throw invalidInput(
        'Share links always decrypt; omit --no-decrypt, or pass the root CID to download ciphertext.',
        'decrypt'
      )
    }
    const rootCid = parsed.rootCid.toV1().toString()
    const destination = input.output ?? rootCid
    const output = resolve(destination)
    await claimOutput(output, destination)
    let accessKey: Hex
    try {
      accessKey = shareKey(parsed, input.accessKey)
      // Verify the Access key, Delivery signatures, and expiry before downloading.
      await shareOwner(parsed, accessKey)
    } catch (error) {
      if (error instanceof ShareLinkError) {
        throw shareLinkError(
          error,
          parsed.accessKey == null ? 'accessKey' : 'target'
        )
      }
      throw error
    }
    const otherNetwork =
      app.network === 'calibration' ? 'mainnet' : 'calibration'
    const dag = await downloadDag({
      url: getUrl(app.apiUrl, app.network, rootCid),
      rootCid,
      output,
      notFound: ({ url, redirected }) =>
        isProviderIpfs404(url, redirected)
          ? new CliError({
              code: ErrorCodes.notFound,
              message: `The provider has not indexed ${rootCid} yet. Curio serves /ipfs a few minutes after the commit.`,
              retryable: true,
              retryAfterSeconds: INDEX_RETRY_SECONDS,
              next: [
                {
                  by: 'agent',
                  description:
                    'Wait a minute for Curio to index /ipfs and run filecoin get again',
                },
              ],
            })
          : new CliError({
              code: ErrorCodes.notFound,
              message: `No provider serves ${rootCid} on ${app.network}.`,
              next: [
                {
                  by: 'agent',
                  description: `Retry with --network ${otherNetwork} if the upload was stored on ${otherNetwork}`,
                },
              ],
            }),
      decrypt: {
        mode: 'require',
        open: (envelope) =>
          decryptTo({
            envelope,
            key: { kind: 'share', share: parsed, accessKey },
            output: destination,
            signal: ctx.signal,
          }),
      },
      signal: ctx.signal,
    })
    return ctx.ok({
      kind: dag.kind,
      rootCid,
      output: dag.output,
      size: dag.size,
      ...decryptedFields(dag),
      url: dag.url,
    })
  }

  const match = localResource(app, target)
  const resource = match?.resource
  // A path given is checked before any request, on every route.
  if (input.output !== undefined) {
    await claimOutput(resolve(input.output))
  }

  if (!resource) {
    const pieceCid = Piece.tryFrom(target)?.toString()
    const url = getUrl(app.apiUrl, app.network, pieceCid ?? target)
    if (pieceCid) {
      const output = resolve(input.output ?? target)
      if (!input.decrypt && input.output === undefined) {
        await claimOutput(output)
      }
      const piece = await getPiece({
        url,
        pieceCid,
        output,
        decrypt: input.decrypt
          ? decryptRoot('detect', () => grantsForGet(app), {
              app,
              output: input.output,
              signal: ctx.signal,
            })
          : undefined,
        signal: ctx.signal,
      })
      if ('decrypted' in piece) {
        const dag = piece.decrypted
        return ctx.ok({
          kind: dag.kind,
          pieceCid,
          rootCid: piece.rootCid,
          output: dag.output,
          size: dag.size,
          ...decryptedFields(dag),
          url: dag.url,
        })
      }
      return ctx.ok({ kind: 'file', pieceCid, ...piece })
    }
    let rootCid: string
    try {
      // filecoin-api and Curio name roots in CIDv1.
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
    const dag = await downloadDag({
      url,
      rootCid,
      output: resolve(input.output ?? target),
      notFound: () => notFound(`No provider serves ${rootCid}.`),
      ...(input.decrypt
        ? {
            decrypt: decryptRoot('detect', () => grantsForGet(app), {
              app,
              output: input.output,
              signal: ctx.signal,
            }),
          }
        : {}),
      signal: ctx.signal,
    })
    return ctx.ok({
      kind: dag.kind,
      rootCid,
      output: dag.output,
      size: dag.size,
      ...decryptedFields(dag),
      url: dag.url,
    })
  }

  const wantsPiece = Boolean(match?.byPieceCid)
  // Checked before the download, so a missing Grant fails fast.
  const grants =
    resource.encrypted && input.decrypt ? await grantsForGet(app) : undefined
  const decrypt =
    grants &&
    decryptRoot('require', async () => grants, {
      app,
      output: input.output,
      signal: ctx.signal,
    })
  if (resource.rootCid && !wantsPiece) {
    const dag = await downloadDag({
      url: providerIpfsUrl(resource),
      rootCid: resource.rootCid,
      output: resolve(input.output ?? resource.name),
      notFound: () =>
        notIndexed(
          resource,
          target,
          input.decrypt,
          app.credentials.grant !== undefined
        ),
      ...(decrypt ? { decrypt } : {}),
      signal: ctx.signal,
    })
    return ctx.ok({
      kind: dag.kind,
      ref: resource.ref,
      pieceCid: resource.pieceCid,
      rootCid: resource.rootCid,
      output: dag.output,
      size: dag.size,
      ...decryptedFields(dag),
      url: dag.url,
    })
  }

  if (decrypt) {
    const piece = await getPiece({
      url: providerPieceUrl(resource),
      pieceCid: resource.pieceCid,
      // Never kept as stored: only where the copies are staged.
      output: input.output === undefined ? undefined : resolve(input.output),
      rootCid: resource.rootCid,
      decrypt,
      notFound: () =>
        notFound(`The provider does not have ${resource.pieceCid}.`),
      signal: ctx.signal,
    })
    if (!('decrypted' in piece)) {
      throw new Error('A required decryption kept the piece.')
    }
    const dag = piece.decrypted
    return ctx.ok({
      kind: dag.kind,
      ref: resource.ref,
      pieceCid: resource.pieceCid,
      rootCid: resource.rootCid,
      output: dag.output,
      size: dag.size,
      ...decryptedFields(dag),
      url: dag.url,
    })
  }

  const output = resolve(
    input.output ?? (resource.rootCid ? `${resource.name}.car` : resource.name)
  )
  if (input.output === undefined) await claimOutput(output)
  const piece = await getPiece({
    url: providerPieceUrl(resource),
    pieceCid: resource.pieceCid,
    output,
    notFound: () =>
      notFound(`The provider does not have ${resource.pieceCid}.`),
    signal: ctx.signal,
  })
  if ('decrypted' in piece) throw new Error('A plain get decrypted the piece.')
  return ctx.ok({
    kind: 'file',
    ref: resource.ref,
    pieceCid: resource.pieceCid,
    ...piece,
  })
})
