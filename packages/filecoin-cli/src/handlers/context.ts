import type { Context, Mode } from 'clipact'
import { type App, createApp } from '../app.ts'
import type { ScopeId } from '../auth/scopes.ts'
import {
  notLoggedIn,
  requireSession,
  resolveCredentials,
} from '../auth/session.ts'
import { store } from '../config.ts'
import { notFound, resumeStep } from '../errors.ts'
import { globals } from '../globals.ts'
import type { Network } from '../network.ts'
import { getOperation, type Operation } from '../state/operations.ts'
import {
  type AccountScope,
  getResource,
  type Resource,
} from '../state/resources.ts'
import type { JobContext } from '../storage/jobs.ts'
import { createSynapseBackend } from '../storage/synapse.ts'

/** The shared account input of a command (`commands/shared.ts`). */
export type AccountInput = {
  network?: Network | undefined
  sessionKey?: string | undefined
  rootAddress?: string | undefined
  /** `FILECOIN_GRANT`, on commands that spread `encryptionAccount`. */
  grant?: string | undefined
}

/** The parts of a clipact handler context that jobs report through. */
export type JobReporter = Pick<
  // biome-ignore lint/suspicious/noExplicitAny: any command's context
  Context<any, any>,
  'signal' | 'progress' | 'checkpoint'
>

/**
 * Who runs the CLI, for console link tags: the detected agent's name, `human`
 * at an interactive terminal, or `automation` otherwise (CI, a pipe).
 */
export function driverOf(mode: Pick<Mode, 'agent' | 'interactive'>): string {
  if (mode.agent) return mode.agent
  return mode.interactive ? 'human' : 'automation'
}

/**
 * Build the invocation context from a handler's account input, the CLI's
 * globals, its folder and store, and the signal. Console links get tags
 * naming the driver unless the user opted out of telemetry with
 * `DO_NOT_TRACK` or `FILECOIN_TELEMETRY=0`. Shared setup is a plain
 * function each handler calls; clipact has no middleware. The folder is
 * created with mode 0700 unless `create` is false, as for `doctor`, which
 * reports a folder it cannot create instead of failing.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/framework-design.md#defining-commands
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#globals
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#storage
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#telemetry
 */
export async function appFor(
  // biome-ignore lint/suspicious/noExplicitAny: any command's context
  ctx: Context<any, any> & { input: AccountInput },
  { create = true }: { create?: boolean } = {}
): Promise<App> {
  const { network, sessionKey, rootAddress, grant } = ctx.input
  const [dir, config, telemetry] = await Promise.all([
    ctx.dir({ create }),
    store.get(ctx),
    ctx.telemetry(),
  ])
  return createApp({
    ...globals.get(ctx),
    config,
    dir,
    linkTags: telemetry.optedOut ? undefined : { driver: driverOf(ctx.mode) },
    network,
    sessionKey,
    rootAddress,
    grant,
    signal: ctx.signal,
  })
}

/**
 * Account scope for local state queries. Needs a session, or at least its
 * owner; reports a pending login or invalid credentials as such.
 */
export function accountScope(app: App): AccountScope {
  const credentials = resolveCredentials(app)
  if (!credentials) throw notLoggedIn(app.network)
  return { chainId: app.chain.id.toString(), payer: credentials.rootAddress }
}

/**
 * Build a job context: a session key holding `scopes`, the synapse-core
 * backend, and the handler's signal, progress, and checkpoint. The operation
 * ID is printed as soon as the job is saved, so it survives a SIGKILL.
 */
export async function jobContext(
  app: App,
  scopes: readonly ScopeId[],
  ctx: JobReporter
): Promise<JobContext> {
  const sessionKey = await requireSession(app, scopes)
  return {
    db: app.db(),
    backend: createSynapseBackend(app, sessionKey),
    chainId: app.chain.id.toString(),
    payer: sessionKey.rootAddress,
    apiUrl: app.apiUrl,
    stagingDir: app.stagingDir,
    signal: ctx.signal,
    progress: (event) => ctx.progress(event),
    onOperation: (op) =>
      ctx.checkpoint({ id: op.id, next: [resumeStep(op.id)] }),
  }
}

/** Resolve a managed resource in the current account scope. */
export function findResource(app: App, ref: string): Resource {
  const resource = getResource(app.db(), ref, accountScope(app))
  if (!resource) {
    throw notFound(`No managed resource ${ref}.`, {
      by: 'agent',
      command: 'filecoin ls',
      description: "List the wallet's stored pieces and their refs",
    })
  }
  return resource
}

/** Resolve an operation in the current account scope. */
export function findOperation(app: App, id: string): Operation {
  const op = getOperation(app.db(), id, accountScope(app))
  if (!op) {
    throw notFound(`No operation ${id}.`, {
      by: 'agent',
      command: 'filecoin operations ls',
      description: 'List operations',
    })
  }
  return op
}
