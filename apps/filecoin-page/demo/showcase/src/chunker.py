"""Split a file into fixed-size leaves, as a UnixFS importer does."""

from dataclasses import dataclass
from hashlib import sha256


@dataclass(frozen=True)
class Leaf:
    offset: int
    digest: str


def leaves(data: bytes, size: int = 262_144) -> list[Leaf]:
    return [
        Leaf(offset, sha256(data[offset : offset + size]).hexdigest())
        for offset in range(0, len(data), size)
    ]


if __name__ == "__main__":
    for leaf in leaves(b"filecoin" * 100_000):
        print(leaf.offset, leaf.digest[:16])
