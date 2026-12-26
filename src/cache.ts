// Small in-memory copies of things read from the database, so the same answer isn't fetched again and again.
// ONLY copies: the database stays the one truth and nothing is ever written only here. A server that sleeps (the free plan
// stops it after 15 idle minutes), restarts or crashes simply starts with an empty cache and fills it from the database again.

/** copies by key, each good for ttlMs; loads that arrive together share one; a dropped key is read fresh next time */
export class TtlCache<V> {
  private map = new Map<string, { at: number; value: Promise<V> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly max = 3_000,
  ) {}

  get size(): number {
    return this.map.size;
  }

  /** the copy, or load() when there is none (or it is too old); a load that fails is never kept */
  get(key: string, load: () => Promise<V>, now = Date.now()): Promise<V> {
    const hit = this.map.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    // full: old ones go, then everything (it only costs one fresh read each)
    if (this.map.size >= this.max) {
      for (const [k, v] of this.map) if (now - v.at >= this.ttlMs) this.map.delete(k);
      if (this.map.size >= this.max) this.map.clear();
    }
    const entry = { at: now, value: load() };
    this.map.set(key, entry);
    entry.value.catch(() => this.map.get(key) === entry && this.map.delete(key));
    return entry.value;
  }

  /** is this very load still the kept one (nobody dropped it while it ran) */
  holds(key: string, value: Promise<V>): boolean {
    return this.map.get(key)?.value === value;
  }

  drop(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}
