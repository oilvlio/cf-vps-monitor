/** Bound concurrent history reads and coalesce identical requests per isolate. */
export class MonitorMetricsQuota {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly maxConcurrent = 16) {}

  /** 相同查询合并；不同查询超出 isolate 并发预算时立即拒绝，不排无界队列。 */
  run<T>(key: string, load: () => Promise<T>): Promise<T> | null {
    const existing = this.pending.get(key);
    if (existing) return existing as Promise<T>;
    if (this.pending.size >= this.maxConcurrent) return null;
    const request = Promise.resolve().then(load).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }
}
