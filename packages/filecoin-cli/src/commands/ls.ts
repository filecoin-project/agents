import { defineCommand } from 'clipact'
import * as z from 'zod'
import { READ_ERRORS } from '../errors.ts'
import {
  account,
  accountEnv,
  decimalId,
  formatBytes,
  paging,
  storedPiece,
} from './shared.ts'

/** `filecoin ls`: the wallet's pieces from filecoin-api, newest first. */
export const ls = defineCommand({
  name: 'ls',
  description: "List the wallet's stored pieces, newest first",
  examples: [
    'filecoin ls',
    'filecoin ls --provider 9',
    'filecoin ls --all --limit 50',
  ],
  input: z.strictObject({
    ...paging,
    provider: decimalId('provider')
      .optional()
      .describe('Only pieces with this storage provider'),
    all: z
      .boolean()
      .default(false)
      .describe('Include pieces removed from their data sets'),
    ...account,
  }),
  env: accountEnv,
  secrets: ['sessionKey'],
  secretFiles: ['sessionKey'],
  output: z.object({
    network: z.string(),
    pieces: z.array(storedPiece),
    nextCursor: z.string().optional(),
  }),
  errors: READ_ERRORS,
  readOnly: true,
  human: (data) =>
    data.pieces.length === 0
      ? `No pieces on ${data.network}.`
      : [
          ...data.pieces.map((p) =>
            [
              `${p.dataSetId}/${p.pieceId}`.padEnd(12),
              (p.size === undefined ? '?' : formatBytes(p.size)).padStart(10),
              p.name ?? '',
              p.resourceRef ?? '',
              p.rootCid ?? p.pieceCid ?? '',
              p.removed ? 'removed' : '',
            ]
              .filter(Boolean)
              .join('  ')
          ),
          ...(data.nextCursor ? [`more: --cursor ${data.nextCursor}`] : []),
        ].join('\n'),
  handler: () => import('../handlers/ls.ts'),
})
