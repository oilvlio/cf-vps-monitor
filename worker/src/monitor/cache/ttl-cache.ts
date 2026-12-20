/**
 * 进程内 TTL 缓存：固定过期时间 + 按写入顺序淘汰最旧条目。
 *
 * - 读取时惰性删除过期条目；
 * - 写入时顺手清理队头已过期条目，避免不断变化的查询键让过期大对象滞留到被逐条淘汰；
 * - 可选配置总字节预算（maxBytes + sizeOf），超出预算时按写入顺序淘汰最旧条目，
 *   单条本身超过 maxBytes 时不写入缓存。
 */
export type TtlCacheOptions<V> = {
  maxBytes?: number;
  sizeOf?: (value: V) => number;
};

type TtlCacheEntry<V> = {
  value: V;
  expiresAt: number;
  bytes: number;
};

export class TtlCache<V> {
  private readonly entries = new Map<string, TtlCacheEntry<V>>();
  private readonly maxBytes: number | null;
  private readonly sizeOf?: (value: V) => number;
  private totalBytes = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    options: TtlCacheOptions<V> = {},
  ) {
    this.maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : null;
    this.sizeOf = options.sizeOf;
  }

  private deleteEntry(key: string, entry: TtlCacheEntry<V>): void {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(key, entry);
      }
    }
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.deleteEntry(key, entry);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, ttlMs = this.ttlMs): void {
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing) this.deleteEntry(key, existing);
    this.pruneExpired(now);

    const bytes = this.maxBytes !== null && this.sizeOf
      ? Math.max(0, Math.trunc(this.sizeOf(value)))
      : 0;
    if (this.maxBytes !== null && bytes > this.maxBytes) return;

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries ||
        (this.maxBytes !== null && this.totalBytes + bytes > this.maxBytes))
    ) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.deleteEntry(oldest[0], oldest[1]);
    }

    this.entries.set(key, { value, expiresAt: now + ttlMs, bytes });
    this.totalBytes += bytes;
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing) this.deleteEntry(key, existing);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}
