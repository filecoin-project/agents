/**
 * Small bounded-map eviction helper shared by the gateway, piece loader, and
 * service worker.
 *
 * @module
 */

/**
 * Drop the oldest entries from a `Map` until its size is at most `limit`.
 * An optional `keep` key is skipped and never evicted.
 *
 * @param map - The map to trim, in insertion order.
 * @param limit - The most entries to keep.
 * @param keep - An optional key to preserve while evicting.
 */
export function evictOldest<K>(
  map: Map<K, unknown>,
  limit: number,
  keep?: K
): void {
  for (const key of map.keys()) {
    if (map.size <= limit) break
    if (key !== keep) map.delete(key)
  }
}
