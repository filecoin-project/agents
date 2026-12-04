# filecoin.page showcase

This folder holds one file for every viewer in filecoin.page. Your browser
fetched it from a Filecoin storage provider and checked every block against
its CID before it showed you this page.

Pick a file in the tree, or follow a link:

| File | Viewer |
| --- | --- |
| [images/photo.jpg](images/photo.jpg) | Image, with zoom and pan |
| [images/logo.svg](images/logo.svg) | Image, vector |
| [images/transparent.png](images/transparent.png) | Image, on a checkerboard |
| [images/spinner.gif](images/spinner.gif) | Image, animated |
| [media/clip.mp4](media/clip.mp4) | Video, with seeking by byte range |
| [media/clip.webm](media/clip.webm) | Video |
| [media/tone.mp3](media/tone.mp3) | Audio |
| [docs/paper.pdf](docs/paper.pdf) | PDF, three pages |
| [docs/guide.md](docs/guide.md) | Markdown |
| [src/retrieve.ts](src/retrieve.ts) | Code |
| [site/](site/) | A folder with an `index.html`, shown as a web page |
| [data/sample.bin](data/sample.bin) | No viewer, offered as a download |

## An image stored beside this file

![The Filecoin logo on a blue gradient](images/photo.jpg)

## Code blocks

```ts
/** Check a block against its CID before using it. */
export async function verify(cid: CID, bytes: Uint8Array): Promise<void> {
  const digest = await sha256.digest(bytes)
  if (!equals(digest.bytes, cid.multihash.bytes)) {
    throw new Error(`Block does not match ${cid}`)
  }
}
```

```python
def chunk(data: bytes, size: int = 262_144) -> list[bytes]:
    """Split a file into leaves of at most `size` bytes."""
    return [data[i : i + size] for i in range(0, len(data), size)]
```

```rust
fn fits(piece_size: u64, sector_size: u64) -> bool {
    piece_size.is_power_of_two() && piece_size <= sector_size
}
```

```bash
filecoin put ./showcase --network calibration
```

```json
{ "cid": "bafy...", "kind": "directory", "index": false, "size": 0 }
```

```diff
- const provider = providers[0]
+ const provider = await race(providers.map(firstByte))
```

## Diagrams

How a first visit loads:

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Worker
  participant R as Router
  participant P as Storage provider
  B->>W: GET {cid}.filecoin.page
  W-->>B: Shell, 29 kB
  par
    B->>R: Who has this CID?
    R-->>B: Providers
  and
    B->>B: Install service worker
  end
  B->>P: GET /ipfs/{cid}?format=car
  P-->>B: Blocks
  B->>B: Verify each block
```

What the gateway shows for a path:

```mermaid
flowchart TD
  A[Path in the address bar] --> B{What is it?}
  B -->|Folder with index.html| C[Web page]
  B -->|Folder without one| D[File tree]
  B -->|File| E{Type}
  E -->|HTML| C
  E -->|Image, video, audio, PDF| F[Viewer]
  E -->|Markdown or code| G[Reader]
  E -->|Anything else| H[Download]
```

## Math

A CID commits to its content. For a hash function $H$ and a block $b$, the
gateway accepts $b$ only when $H(b) = \text{digest}(\text{cid})$.

A file of $n$ bytes in leaves of $s$ bytes, under nodes with $w$ links, has a
tree of depth

$$
d = \left\lceil \log_w \left\lceil \frac{n}{s} \right\rceil \right\rceil
$$

The chance that two of $k$ random 256-bit digests collide is about

$$
p \approx 1 - e^{-\frac{k^2}{2 \cdot 2^{256}}}
$$

and Euler's identity still holds: $e^{i\pi} + 1 = 0$.

```math
\sum_{i=1}^{n} i = \frac{n(n+1)}{2}
```

## Lists and quotes

- [x] Fetch from a storage provider
- [x] Verify every block
- [ ] Trust a server

> The service worker is the gateway. No server in between reads the content.

1. The page finds providers.
2. The service worker fetches a CAR.
3. Each block is hashed and compared with its CID.
