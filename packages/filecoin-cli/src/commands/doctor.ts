import { defineCommand } from 'clipact'
import * as z from 'zod'
import { STORAGE_ERRORS } from '../errors.ts'
import { account, accountEnv } from './shared.ts'

/** A resolved setting and where its value came from. */
const setting = z.object({
  value: z.string(),
  source: z
    .enum(['input', 'env', 'config', 'default'])
    .describe('input means --network or FILECOIN_NETWORK'),
})

/** Running version, detected install method, and cached update status. */
const updateStatus = z
  .object({
    version: z.string().describe('Running CLI version'),
    installMethod: z.enum(['homebrew', 'standalone', 'ephemeral', 'npm']),
    packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).optional(),
    updateAvailable: z.boolean(),
    latestVersion: z.string().optional(),
    lastAttemptedAt: z.string().optional(),
    lastSuccessfulAt: z.string().optional(),
    notifierDisabled: z.boolean(),
    disabledBy: z.string().optional(),
  })
  .describe(
    'Running version, detected install method, and cached update status from update-check.json'
  )

/** Formats {@link updateStatus} for human mode. */
function formatUpdate(update: z.infer<typeof updateStatus>): string {
  const via = update.packageManager
    ? `${update.installMethod}/${update.packageManager}`
    : update.installMethod
  const latest = update.latestVersion
    ? update.updateAvailable
      ? `, latest ${update.latestVersion} available`
      : ', up to date'
    : ''
  return `version: ${update.version} (${via}${latest})`
}

/**
 * `filecoin doctor`: resolved settings with their sources, and quick checks of the
 * state database and the RPC endpoint.
 *
 * @see https://github.com/hugomrdias/agents/blob/main/docs/agent-cli/guidelines.md#configuration-and-environment
 */
export const doctor = defineCommand({
  name: 'doctor',
  description: 'Show resolved settings and check the state database and RPC',
  examples: ['filecoin doctor', 'filecoin doctor --network mainnet'],
  input: z.strictObject(account),
  env: accountEnv,
  secrets: ['sessionKey'],
  secretFiles: ['sessionKey'],
  output: z.object({
    update: updateStatus,
    network: setting,
    rpcUrl: setting,
    consoleUrl: setting,
    apiUrl: setting,
    configFile: z.string(),
    dir: setting
      .extend({
        variable: z
          .string()
          .optional()
          .describe('FILECOIN_CONFIG_DIR, or XDG_DATA_HOME on Linux'),
      })
      .describe('Folder of config.json, state.db, and staged input'),
    credentials: z
      .enum(['env', 'config', 'pending', 'none'])
      .describe(
        'env means supplied via FILECOIN_SESSION_KEY or --session-key-file'
      ),
    checks: z.array(
      z.object({ name: z.string(), ok: z.boolean(), message: z.string() })
    ),
  }),
  errors: [...STORAGE_ERRORS],
  readOnly: true,
  human: (data) =>
    [
      formatUpdate(data.update),
      `network: ${data.network.value} (${data.network.source})`,
      `rpc: ${data.rpcUrl.value} (${data.rpcUrl.source})`,
      `console: ${data.consoleUrl.value} (${data.consoleUrl.source})`,
      `api: ${data.apiUrl.value} (${data.apiUrl.source})`,
      `config: ${data.configFile}`,
      `folder: ${data.dir.value} (${data.dir.variable ?? data.dir.source})`,
      `credentials: ${data.credentials}`,
      ...data.checks.map(
        (check) => `${check.ok ? 'ok' : 'FAIL'} ${check.name}: ${check.message}`
      ),
    ].join('\n'),
  handler: () => import('../handlers/doctor.ts'),
})
