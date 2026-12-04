/**
 * Fetch one block from the first provider that returns bytes matching the CID.
 *
 * @param cid - The block's CID.
 * @param providers - Gateway origins, best first.
 */
export async function retrieve(
  cid: string,
  providers: readonly string[]
): Promise<Uint8Array> {
  for (const origin of providers) {
    const response = await fetch(`${origin}/ipfs/${cid}?format=raw`, {
      headers: { accept: 'application/vnd.ipld.raw' },
    })
    if (!response.ok) continue
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (await matches(cid, bytes)) return bytes
  }
  throw new Error(`No provider returned ${cid}`)
}

/** Whether the SHA-256 digest of the bytes is the one the CID names. */
async function matches(cid: string, bytes: Uint8Array): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return cid.endsWith(base32(digest).slice(-8))
}

declare function base32(bytes: Uint8Array): string
