import {
  encryptPlan,
  type OwnerSigner,
  openArchive,
  parseShareLink,
  planInnerCar,
  shareKeyResolver,
} from '@filecoin-project/encryption'
import type { CID } from 'multiformats/cid'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import {
  findCommitment,
  findUpload,
  shareWithOwner,
  toUnlockError,
  type UnlockErrorCode,
} from '../src/app/owner.ts'
import {
  connectWallet,
  rememberSignatures,
  type Wallet,
  walletSigner,
} from '../src/app/wallet.ts'
import { Gateway } from '../src/ipfs/gateway.ts'
import { Network } from '../src/ipfs/network.ts'
import {
  buildDag,
  childOf,
  collect,
  type Dag,
  fakeWeb,
} from './helpers/fixture.ts'

const VIEWER = 'https://root.example/_fp/share'

/** An encrypted folder with one file, as filecoin-pin writes it, owned by `owner`. */
async function sealed(
  owner: OwnerSigner,
  text: string
): Promise<{
  envelope: Uint8Array
  labels: Record<string, unknown>
  commitment: string
}> {
  const bytes = new TextEncoder().encode(text)
  const source = {
    async *stream() {
      yield bytes
    },
    read: (_path: string, offset: number, length: number) =>
      Promise.resolve(bytes.slice(offset, offset + length)),
  }
  const plan = await planInnerCar(
    {
      type: 'directory',
      name: 'vault',
      entries: [{ type: 'file', path: 'notes.md', size: bytes.length }],
    },
    source
  )
  const result = await encryptPlan(plan, source, {
    credentials: { owner },
    dataSets: [],
  })
  return {
    envelope: await collect(result.envelope),
    labels: result.labels as unknown as Record<string, unknown>,
    commitment: result.dataSetMetadata['foc/kc'] as string,
  }
}

/** A signer that counts what the wallet is asked. */
function counting(signer: OwnerSigner): OwnerSigner & { asked: number } {
  const counted = {
    address: signer.address,
    asked: 0,
    signTypedData: async (
      args: Parameters<OwnerSigner['signTypedData']>[0]
    ) => {
      counted.asked++
      return await signer.signTypedData(args)
    },
  }
  return counted
}

const owner = privateKeyToAccount(generatePrivateKey())
const stranger = privateKeyToAccount(generatePrivateKey())

/** One upload stored three ways, and a plain folder. */
async function fixtures() {
  const { envelope, labels, commitment } = await sealed(owner, '# Secret\n')
  const options = { chunk: 64 * 1024, width: 174 }
  const bare = await buildDag({ 'encrypted.fee': envelope }, options)
  const mixed = await buildDag(
    {
      'encrypted.fee': envelope,
      'index.html': '<script>steal()</script>',
    },
    options
  )
  const plain = await buildDag({ 'readme.md': '# Plain\n' }, options)
  // The other upload's salt in this upload's header: its key would open the other one.
  const other = await sealed(owner, '# Other\n')
  const salt = (value: Record<string, unknown>): Uint8Array => {
    const raw = value['foc/salt']
    return typeof raw === 'string'
      ? new TextEncoder().encode(raw)
      : (raw as Uint8Array)
  }
  const forgedBytes = replace(envelope, salt(labels), salt(other.labels))
  const forged = await buildDag({ 'encrypted.fee': forgedBytes }, options)
  const dags: Dag[] = [bare, mixed, plain, forged]
  const gateway = new Gateway(
    new Network({
      routers: ['https://router.test'],
      fetch: fakeWeb(dags).fetch,
    })
  )
  return {
    gateway,
    file: await childOf(bare, 'encrypted.fee'),
    folder: bare.root,
    mixed: mixed.root,
    plain: plain.root,
    forged: await childOf(forged, 'encrypted.fee'),
    commitment,
    groupKeyId: labels['foc/gkid'] as string,
  }
}

/** `bytes` with the one occurrence of `from` replaced by `to`, which has its length. */
function replace(
  bytes: Uint8Array,
  from: Uint8Array,
  to: Uint8Array
): Uint8Array {
  const out = bytes.slice()
  for (let at = 0; at + from.length <= out.length; at++) {
    if (from.every((byte, i) => out[at + i] === byte)) {
      out.set(to, at)
      return out
    }
  }
  throw new Error('the bytes to replace are missing')
}

/** The code an open fails with. */
async function failure(run: Promise<unknown>): Promise<UnlockErrorCode> {
  try {
    await run
  } catch (error) {
    return (error as { code: UnlockErrorCode }).code
  }
  throw new Error('expected a failure')
}

/** The file names the link opens. */
async function opened(link: string, cid: CID, gateway: Gateway) {
  const share = parseShareLink(link)
  expect(share.rootCid.equals(cid)).toBeTruthy()
  const upload = await findUpload(gateway, cid)
  const archive = await openArchive(
    upload.source,
    shareKeyResolver(share, share.accessKey as `0x${string}`)
  )
  const names = archive.list().map((entry) => entry.path)
  archive.close()
  return names
}

describe('opening an upload with the owner wallet', async () => {
  const content = await fixtures()

  it('writes a share link for an envelope stored as the root', async () => {
    const wallet = counting(owner)
    const upload = await findUpload(content.gateway, content.file)
    expect(upload.path).toStrictEqual([])
    expect(upload.header.view.owner).toBe(owner.address.toLowerCase())
    const link = await shareWithOwner(
      upload,
      rememberSignatures(wallet),
      VIEWER
    )
    expect(link.startsWith(`${VIEWER}#v1/`)).toBeTruthy()
    // Two signatures, for Keysmith's check that the wallet signs the same way twice.
    expect(wallet.asked).toBe(2)
    expect(await opened(link, content.file, content.gateway)).toContain(
      'vault/notes.md'
    )
  })

  it('opens a folder that holds only the envelope', async () => {
    const upload = await findUpload(content.gateway, content.folder)
    expect(upload.path).toStrictEqual(['encrypted.fee'])
    const link = await shareWithOwner(upload, rememberSignatures(owner), VIEWER)
    expect(await opened(link, content.folder, content.gateway)).toContain(
      'vault/notes.md'
    )
  })

  it('refuses a folder with other files beside the envelope', async () => {
    await expect(
      findUpload(content.gateway, content.mixed)
    ).rejects.toMatchObject({
      code: 'not-bare',
      message: expect.stringContaining('holds other files'),
    })
  })

  it('refuses a folder it could not list in full', async () => {
    // A listing that stopped at its budget after one entry: the rest is unknown.
    const partial = {
      stat: (cid: CID, path: readonly string[]) =>
        content.gateway.stat(cid, path),
      async *tree() {
        yield [{ path: 'encrypted.fee', kind: 'file' as const, size: 1 }]
        return true
      },
      open: content.gateway.open.bind(content.gateway),
    } as unknown as Gateway
    await expect(findUpload(partial, content.folder)).rejects.toMatchObject({
      code: 'not-bare',
      message: expect.stringContaining('could not be listed in full'),
    })
  })

  it('refuses content that is not encrypted', async () => {
    expect(await failure(findUpload(content.gateway, content.plain))).toBe(
      'not-encrypted'
    )
  })

  it('refuses another account before the wallet signs', async () => {
    const wallet = counting(stranger)
    const upload = await findUpload(content.gateway, content.file)
    expect(
      await failure(shareWithOwner(upload, rememberSignatures(wallet), VIEWER))
    ).toBe('not-owner')
    expect(wallet.asked).toBe(0)
  })

  it('refuses a wallet whose signatures differ', async () => {
    let flip = 0
    const shaky: OwnerSigner = {
      address: owner.address,
      signTypedData: async (args) => {
        flip++
        // A second signature of the same message with another valid value.
        return flip % 2 === 1
          ? await owner.signTypedData(args)
          : await stranger.signTypedData(args)
      },
    }
    const upload = await findUpload(content.gateway, content.file)
    expect(
      await failure(shareWithOwner(upload, rememberSignatures(shaky), VIEWER))
    ).toBe('not-deterministic')
  })

  it('writes no link for a header that names another upload', async () => {
    const upload = await findUpload(content.gateway, content.forged)
    expect(
      await failure(shareWithOwner(upload, rememberSignatures(owner), VIEWER))
    ).toBe('wrong-key')
  })

  it('maps a declined signature', async () => {
    const declining: OwnerSigner = {
      address: owner.address,
      signTypedData: () =>
        Promise.reject(
          Object.assign(new Error('User rejected the request.'), {
            code: 4001,
          })
        ),
    }
    const upload = await findUpload(content.gateway, content.file)
    expect(
      await failure(
        shareWithOwner(upload, rememberSignatures(declining), VIEWER)
      )
    ).toBe('declined')
  })

  it('signs once with the recorded commitment', async () => {
    const wallet = counting(owner)
    const upload = await findUpload(content.gateway, content.file)
    const link = await shareWithOwner(
      upload,
      rememberSignatures(wallet),
      VIEWER,
      content.commitment
    )
    expect(wallet.asked).toBe(1)
    expect(await opened(link, content.file, content.gateway)).toContain(
      'vault/notes.md'
    )
  })

  it('asks for a second signature when the commitment does not match', async () => {
    const wallet = counting(owner)
    const upload = await findUpload(content.gateway, content.file)
    const link = await shareWithOwner(
      upload,
      rememberSignatures(wallet),
      VIEWER,
      `v2.${'0'.repeat(32)}`
    )
    expect(wallet.asked).toBe(2)
    expect(await opened(link, content.file, content.gateway)).toContain(
      'vault/notes.md'
    )
  })

  const walletFor = (
    request: (args: { method: string; params?: unknown[] }) => Promise<unknown>
  ): Wallet => ({
    info: { uuid: 'u', name: 'Test', icon: '', rdns: 'test.wallet' },
    provider: { request } as unknown as Wallet['provider'],
  })

  it('requests accounts and signs Keysmith typed data via eth_signTypedData_v4', async () => {
    const calls: string[] = []
    const wallet = walletFor(async ({ method, params }) => {
      calls.push(method)
      if (method === 'eth_requestAccounts') return [owner.address.toLowerCase()]
      if (method === 'eth_signTypedData_v4') {
        expect(params?.[0]).toBe(owner.address)
        const parsed = JSON.parse(String(params?.[1])) as {
          types: Record<string, unknown>
          domain: Record<string, unknown>
          primaryType: string
          message: Record<string, unknown>
        }
        expect(parsed.types.EIP712Domain).toEqual([
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
        ])
        const { EIP712Domain: _, ...own } = parsed.types
        return await owner.signTypedData({
          ...parsed,
          types: own,
        } as Parameters<typeof owner.signTypedData>[0])
      }
      throw new Error(`unexpected ${method}`)
    })

    const accounts = await connectWallet(wallet)
    expect(accounts).toEqual([owner.address])

    const upload = await findUpload(content.gateway, content.file)
    const link = await shareWithOwner(
      upload,
      rememberSignatures(walletSigner(wallet, accounts[0] as `0x${string}`)),
      VIEWER,
      content.commitment
    )
    expect(calls).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4'])
    expect(await opened(link, content.file, content.gateway)).toContain(
      'vault/notes.md'
    )
  })

  it('maps EIP-1193 code 4001 to declined', async () => {
    const wallet = walletFor(async () => {
      throw Object.assign(new Error('User rejected the request.'), {
        code: 4001,
      })
    })
    const upload = await findUpload(content.gateway, content.file)
    const error = await shareWithOwner(
      upload,
      rememberSignatures(walletSigner(wallet, owner.address)),
      VIEWER,
      content.commitment
    ).catch((caught: unknown) => toUnlockError(caught))
    expect(error).toMatchObject({ code: 'declined' })
  })
})

describe('finding the recorded commitment', () => {
  const GKID = `0x${'ab'.repeat(16)}`
  const COMMITMENT = `v2.${'cd'.repeat(16)}`
  const dataSet = (id: number, metadata: Record<string, string>) => ({
    dataSetId: String(id),
    metadata,
    deleted: false,
  })
  const encrypted = (commitment = COMMITMENT, gkid = GKID) => ({
    'foc/enc': '1',
    'foc/gkid': gkid,
    'foc/kc': commitment,
  })
  /** A fake Filecoin API: data sets by network, in pages of one. */
  const api = (byNetwork: Record<string, ReturnType<typeof dataSet>[]>) => {
    const asked: string[] = []
    const fetcher = (async (input: URL) => {
      const url = new URL(input)
      asked.push(`${url.pathname}?${url.searchParams}`)
      const network = url.pathname.split('/')[2] ?? ''
      const sets = byNetwork[network]
      if (sets == null) return new Response('down', { status: 503 })
      const at = Number(url.searchParams.get('cursor') ?? 0)
      return Response.json({
        data: sets.slice(at, at + 1),
        nextCursor: at + 1 < sets.length ? String(at + 1) : null,
      })
    }) as unknown as typeof fetch
    return { fetcher, asked }
  }

  it('reads every page of both networks', async () => {
    const { fetcher, asked } = api({
      mainnet: [dataSet(1, {}), dataSet(2, encrypted())],
      calibration: [],
    })
    expect(
      await findCommitment('https://api.test', '0xABC', GKID, {
        fetch: fetcher,
      })
    ).toBe(COMMITMENT)
    expect(asked).toContain(
      '/v1/mainnet/data-sets?owner=0xabc&limit=200&cursor=1'
    )
  })

  it('finds none for another group key, or when networks disagree', async () => {
    const other = api({
      mainnet: [dataSet(1, encrypted(COMMITMENT, `0x${'ef'.repeat(16)}`))],
    })
    expect(
      await findCommitment('https://api.test', '0xabc', GKID, {
        fetch: other.fetcher,
      })
    ).toBeUndefined()
    const split = api({
      mainnet: [dataSet(1, encrypted())],
      calibration: [dataSet(2, encrypted(`v2.${'01'.repeat(16)}`))],
    })
    expect(
      await findCommitment('https://api.test', '0xabc', GKID, {
        fetch: split.fetcher,
      })
    ).toBeUndefined()
  })

  it('uses the network that answers when the other is down', async () => {
    const { fetcher } = api({ calibration: [dataSet(1, encrypted())] })
    expect(
      await findCommitment('https://api.test', '0xabc', GKID, {
        fetch: fetcher,
      })
    ).toBe(COMMITMENT)
  })
})
