import { defineCommand } from 'clipact'
import * as z from 'zod'
import { INSPECT_ERRORS } from '../../errors.ts'
import {
  account,
  accountEnv,
  dataSet,
  decimalId,
  formatBytes,
  paging,
  pieceBase,
} from '../shared.ts'

/** One piece of a data set, linked to its managed resource when there is one. */
export const dataSetPiece = pieceBase

/** `filecoin datasets inspect <id>`: a data set, its provider, and its pieces. */
export const inspect = defineCommand({
  name: 'inspect',
  description: 'Show a data set with its provider and pieces',
  examples: [
    'filecoin datasets inspect 39723',
    'filecoin datasets inspect 39723 --removed',
  ],
  input: z.strictObject({
    id: decimalId('data set').describe('Data set ID'),
    ...paging,
    removed: z
      .boolean()
      .default(false)
      .describe('Include pieces removed from the data set'),
    ...account,
  }),
  positionals: ['id'],
  env: accountEnv,
  secrets: ['sessionKey'],
  secretFiles: ['sessionKey'],
  output: z.object({
    network: z.string(),
    dataSet,
    provider: z
      .object({
        providerId: z.string(),
        name: z.string().optional(),
        serviceUrl: z.string().optional(),
      })
      .optional(),
    pieces: z.array(dataSetPiece),
    nextCursor: z
      .string()
      .optional()
      .describe('Cursor for the next page of pieces'),
  }),
  errors: INSPECT_ERRORS,
  readOnly: true,
  human: ({ dataSet: ds, provider, pieces, nextCursor }) =>
    [
      `data set ${ds.dataSetId}${ds.deleted ? ' (deleted)' : ''}`,
      `provider: ${provider ? `${provider.providerId} ${provider.name ?? ''} ${provider.serviceUrl ?? ''}`.trim() : (ds.providerId ?? '?')}`,
      ...(ds.source ? [`source: ${ds.source}`] : []),
      `ipfs indexing: ${ds.withIpfsIndexing ? 'yes' : 'no'}`,
      `rail: ${ds.pdpRailId}`,
      ...(ds.pdpEndEpoch ? [`ends at epoch: ${ds.pdpEndEpoch}`] : []),
      pieces.length === 0 ? 'pieces: none' : 'pieces:',
      ...pieces.map((p) =>
        [
          `  ${p.pieceId.padEnd(6)}`,
          p.pieceCid ?? '?',
          p.size === undefined ? '' : formatBytes(p.size),
          p.resourceRef ?? '',
          p.removed ? 'removed' : '',
        ]
          .filter(Boolean)
          .join('  ')
      ),
      ...(nextCursor ? [`more: --cursor ${nextCursor}`] : []),
    ].join('\n'),
  handler: () => import('../../handlers/datasets/inspect.ts'),
})
