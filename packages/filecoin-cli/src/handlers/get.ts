import { resolve } from 'node:path'
import { ShareLinkError } from '@filecoin-project/encryption/errors'
import {
  looksLikeShareLink,
  type ParsedShare,
  parseShareLink,
  shareKey,
  shareOwner,
} from '@filecoin-project/encryption/share'
import { parseCid, toCidV1 } from '@filecoin-project/unixfs/cid'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError, defineHandler } from 'clipact'
import type { Hex } from 'viem'
import type { App } from '../app.ts'
import { type GetGrants, grantsForGet } from '../auth/grants.ts'
import { get } from '../commands/get.ts'
import { ErrorCodes, invalidInput, notFound } from '../errors.ts'
import type { Resource } from '../state/resources.ts'
import {
  type DecryptRoot,
  type DownloadDagResult,
  downloadDag,
} from '../storage/dag.ts'
import { decryptTo, shareLinkError } from '../storage/decrypt.ts'
import { claimOutput } from '../storage/files.ts'
import { getPiece } from '../storage/piece-decrypt.ts'
import { getUrl, providerIpfsUrl, providerPieceUrl } from '../storage/urls.ts'
import { appFor, localResource, unknownTarget } from './context.ts'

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
 * once the walk finds an envelope; with `strict`, the caller has already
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

/** Build the `get` output object for a downloaded or decrypted DAG. */
function dagResult(
  dag: DownloadDagResult,
  ids: { ref?: string; pieceCid?: string; rootCid?: string }
) {
  return {
    kind: dag.kind,
    ...(ids.ref ? { ref: ids.ref } : {}),
    ...(ids.pieceCid ? { pieceCid: ids.pieceCid } : {}),
    ...(ids.rootCid ? { rootCid: ids.rootCid } : {}),
    output: dag.output,
    size: dag.size,
    ...(dag.kind === 'folder' ? { files: dag.files } : {}),
    ...(dag.encrypted ? { encrypted: true as const } : {}),
    url: dag.url,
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
 * and a PieceCID from staging after the downloaded piece matches its PieceCID.
 * `--no-decrypt` keeps the ciphertext, as `encrypted.fee` or the stored CAR.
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
    const rootCid = toCidV1(parsed.rootCid).toString()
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
        mode: 'strict',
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
    return ctx.ok(dagResult(dag, { rootCid }))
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
        return ctx.ok(
          dagResult(piece.decrypted, { pieceCid, rootCid: piece.rootCid })
        )
      }
      return ctx.ok({ kind: 'file', pieceCid, ...piece })
    }
    let rootCid: string
    try {
      // filecoin-api and Curio name roots in CIDv1.
      rootCid = toCidV1(parseCid(target)).toString()
    } catch {
      throw unknownTarget(target)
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
    return ctx.ok(dagResult(dag, { rootCid }))
  }

  const wantsPiece = Boolean(match?.byPieceCid)
  // Checked before the download, so a missing Grant fails fast.
  const grants =
    resource.encrypted && input.decrypt ? await grantsForGet(app) : undefined
  const decrypt =
    grants &&
    decryptRoot('strict', async () => grants, {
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
    return ctx.ok(
      dagResult(dag, {
        ref: resource.ref,
        pieceCid: resource.pieceCid,
        rootCid: resource.rootCid,
      })
    )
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
    return ctx.ok(
      dagResult(piece.decrypted, {
        ref: resource.ref,
        pieceCid: resource.pieceCid,
        rootCid: resource.rootCid,
      })
    )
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
