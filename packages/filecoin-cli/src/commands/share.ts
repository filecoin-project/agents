import {
  BAD_VIEWER_URL_MESSAGE,
  FILECOIN_VIEWER_URL,
  isSafeViewerUrl,
} from '@filecoin-project/encryption/utils'
import { defineCommand } from 'clipact'
import * as z from 'zod'
import { ErrorCodes, STORAGE_ERRORS } from '../errors.ts'
import {
  account,
  accountEnv,
  encryptionAccount,
  encryptionAccountEnv,
} from './shared.ts'

/**
 * `filecoin share <target>`: mint a `#v1/` share link for an encrypted upload,
 * named by managed ref, PieceCID, or encrypted IPFS root CID. Reads and
 * authenticates the envelope's header and first chunk, then wraps the piece
 * key to a fresh throwaway key. Share links carry decryption material and
 * cannot be revoked.
 *
 * @see ../../../../docs/filecoin/encryption.md#share-links-open-one-upload
 */
export const share = defineCommand({
  name: 'share',
  description:
    'Create a share link for an encrypted upload (by ref, PieceCID, or encrypted IPFS root CID)',
  examples: [
    'filecoin share res_abc123',
    'filecoin share res_abc123 --restricted',
    'filecoin share bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
  ],
  input: z.strictObject({
    target: z
      .string()
      .describe(
        'Managed resource ref (res_…), PieceCID, or encrypted IPFS root CID'
      ),
    restricted: z
      .boolean()
      .default(false)
      .describe(
        'Omit the Access key from the URL and return it separately as accessKey, to send over another channel'
      ),
    viewerUrl: z
      .string()
      .refine(isSafeViewerUrl, BAD_VIEWER_URL_MESSAGE)
      .optional()
      .describe(
        `Share link viewer URL (https:, or http: on loopback; default: FILECOIN_VIEWER_URL, else ${FILECOIN_VIEWER_URL})`
      ),
    ...account,
    ...encryptionAccount,
  }),
  positionals: ['target'],
  env: {
    ...accountEnv,
    ...encryptionAccountEnv,
    viewerUrl: 'FILECOIN_VIEWER_URL',
  },
  secrets: ['sessionKey', 'grant'],
  output: z.object({
    network: z.string().describe('Network the upload is stored on'),
    url: z
      .string()
      .describe(
        'Share link (#v1/…). Carries the decryption key unless --restricted is set, and cannot be revoked'
      ),
    mode: z
      .enum(['open', 'restricted'])
      .describe(
        'open: the URL alone decrypts the upload; restricted: requires accessKey too'
      ),
    rootCid: z.string().describe('Encrypted IPFS root CID'),
    group: z
      .string()
      .optional()
      .describe('Group the upload belongs to, when scoped under one'),
    accessKey: z
      .string()
      .optional()
      .describe(
        'Access key (fak1_…) to send by another channel; present only with --restricted'
      ),
    ref: z
      .string()
      .optional()
      .describe('Managed resource ref, when the upload is in local state'),
  }),
  errors: [
    ...STORAGE_ERRORS,
    ErrorCodes.authRequired,
    ErrorCodes.loginPending,
    ErrorCodes.grantRequired,
    ErrorCodes.grantRefused,
    ErrorCodes.decryptFailed,
    ErrorCodes.notFound,
    ErrorCodes.verificationFailed,
  ],
  readOnly: true,
  human: (data) =>
    data.mode === 'restricted'
      ? [
          `url: ${data.url}`,
          `accessKey: ${data.accessKey}`,
          'Send the link and Access key over separate channels; the share cannot be revoked.',
        ].join('\n')
      : [
          data.url,
          'Anyone with this link can decrypt the upload; it cannot be revoked.',
        ].join('\n'),
  handler: () => import('../handlers/share.ts'),
})
