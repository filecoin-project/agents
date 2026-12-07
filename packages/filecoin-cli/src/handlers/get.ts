import { resolve } from 'node:path'
import * as Piece from '@filoz/synapse-core/piece'
import { CliError, defineHandler } from 'clipact'
import { CID } from 'multiformats/cid'
import type { App } from '../app.ts'
import { type GetGrants, grantsForGet } from '../auth/grants.ts'
import { resolveCredentials } from '../auth/session.ts'
import { get } from '../commands/get.ts'
import { ErrorCodes, notFound } from '../errors.ts'
import { findResourcesByCid, type Resource } from '../state/resources.ts'
import { type DecryptRoot, downloadDag } from '../storage/dag.ts'
import { decryptTo } from '../storage/decrypt.ts'
import { claimOutput } from '../storage/files.ts'
import { getPiece } from '../storage/piece-decrypt.ts'
import { getUrl, providerIpfsUrl, providerPieceUrl } from '../storage/urls.ts'
import { accountScope, appFor, findResource } from './context.ts'

/** Seconds to wait before retrying a root Curio has not indexed yet. */
const INDEX_RETRY_SECONDS = 60

/**
 * Refuse an output that exists, before any download: with `--force`, only a
 * regular file may be there, to be replaced. A folder or a symlink, even a
 * dangling one, is never replaced.
 */
async function assertWritable(path: string, force: boolean): Promise<void> {
  await claimOutput(path, { kind: 'file', overwrite: force })
}

/**
 * The managed resource a target names: a ref, or a PieceCID or root CID in
 * local state. A CID is looked up only with credentials, since local state
 * is per account; without them, `get` resolves it through filecoin-api.
 */
function localResource(app: App, target: string): Resource | undefined {
  if (target.startsWith('res_')) return findResource(app, target)
  if (!resolveCredentials(app)) return undefined
  return findResourcesByCid(app.db(), accountScope(app), target)[0]
}

/** A retryable `not_found` for a root Curio has not indexed yet. */
function notIndexed(
  resource: Resource,
  target: string,
  decrypt: boolean
): CliError {
  const flag = decrypt ? '' : ' --no-decrypt'
  return new CliError({
    code: ErrorCodes.notFound,
    message: `The provider has not indexed ${resource.rootCid} yet. Curio serves /ipfs a few minutes after the commit.`,
    retryable: true,
    retryAfterSeconds: INDEX_RETRY_SECONDS,
    next: [
      {
        by: 'agent',
        command: `filecoin get ${target}${flag}`,
        description: 'Retry in a minute',
      },
      {
        by: 'agent',
        command: `filecoin get ${resource.pieceCid}${flag}`,
        description:
          resource.encrypted && decrypt
            ? 'Download the stored piece instead, checked by PieceCID, and decrypt it'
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
    force: boolean
    signal: AbortSignal | undefined
  }
): DecryptRoot {
  return {
    mode,
    open: async (envelope) =>
      decryptTo({
        envelope,
        grants: await grants(),
        network: options.app.network,
        output: options.output,
        overwrite: options.force,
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
  const resource = localResource(app, target)
  // A path given is checked before any request, on every route: as a folder
  // when the resource says the output is one, and otherwise as a regular
  // file, the most any route takes. Whatever this refuses, the route would
  // refuse after downloading.
  if (input.output !== undefined) {
    const folder =
      resource?.kind === 'folder' &&
      (resource.encrypted
        ? input.decrypt
        : Boolean(resource.rootCid) && target !== resource.pieceCid)
    await claimOutput(resolve(input.output), {
      kind: folder ? 'folder' : 'file',
      overwrite: input.force,
    })
  }

  if (!resource) {
    const pieceCid = Piece.tryFrom(target)?.toString()
    const url = getUrl(app.apiUrl, app.network, pieceCid ?? target)
    if (pieceCid) {
      const output = resolve(input.output ?? target)
      if (!input.decrypt && !input.output) {
        await assertWritable(output, input.force)
      }
      const piece = await getPiece({
        url,
        pieceCid,
        output,
        overwrite: input.force,
        decrypt: input.decrypt
          ? decryptRoot('detect', () => grantsForGet(app), {
              app,
              output: input.output,
              force: input.force,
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
      throw notFound(`No managed resource, PieceCID, or CID ${target}.`, {
        by: 'agent',
        command: 'filecoin ls',
        description: "List the wallet's stored pieces and their refs",
      })
    }
    const dag = await downloadDag({
      url,
      rootCid,
      output: resolve(input.output ?? target),
      overwrite: input.force,
      notFound: () => notFound(`No provider serves ${rootCid}.`),
      ...(input.decrypt
        ? {
            decrypt: decryptRoot('detect', () => grantsForGet(app), {
              app,
              output: input.output,
              force: input.force,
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

  const wantsPiece = target === resource.pieceCid
  // Checked before the download, so a missing Grant fails fast.
  const grants =
    resource.encrypted && input.decrypt ? await grantsForGet(app) : undefined
  const decrypt =
    grants &&
    decryptRoot('require', async () => grants, {
      app,
      output: input.output,
      force: input.force,
      signal: ctx.signal,
    })
  if (resource.rootCid && !wantsPiece) {
    const dag = await downloadDag({
      url: providerIpfsUrl(resource),
      rootCid: resource.rootCid,
      output: resolve(input.output ?? resource.name),
      // An encrypted upload's DAG is one file, encrypted.fee, whatever the
      // kind of what was encrypted.
      overwrite:
        (resource.kind === 'file' || Boolean(resource.encrypted)) &&
        input.force,
      notFound: () => notIndexed(resource, target, input.decrypt),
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
      overwrite: input.force,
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
  if (!input.output) await assertWritable(output, input.force)
  const piece = await getPiece({
    url: providerPieceUrl(resource),
    pieceCid: resource.pieceCid,
    output,
    overwrite: input.force,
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
