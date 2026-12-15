export interface LocalRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfter: number;
  reset: number;
}

interface BucketState {
  count: number;
  resetAt: number;
  lastSeenAt: number;
}

export class LocalRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private sweepCounter = 0;
  private readonly sweepEvery: number;
  private readonly staleAfterMs: number;

  constructor(options: { sweepEvery?: number; staleAfterMs?: number } = {}) {
    this.sweepEvery = options.sweepEvery ?? 256;
    this.staleAfterMs = options.staleAfterMs ?? 5 * 60_000;
  }

  consume(key: string, max: number, windowMs: number, nowMs = Date.now()): LocalRateLimitResult {
    this.sweepCounter += 1;
    if (this.sweepCounter % this.sweepEvery === 0) {
      this.cleanup(nowMs);
    }

    const current = this.buckets.get(key);
    const state: BucketState = !current || current.resetAt <= nowMs
      ? { count: 0, resetAt: nowMs + windowMs, lastSeenAt: nowMs }
      : current;
    state.count += 1;
    state.lastSeenAt = nowMs;
    this.buckets.set(key, state);

    const retryAfter = Math.max(1, Math.ceil((state.resetAt - nowMs) / 1000));
    const remaining = Math.max(0, max - state.count);
    const reset = Math.ceil(state.resetAt / 1000);
    return {
      allowed: state.count <= max,
      limit: max,
      remaining,
      retryAfter,
      reset,
    };
  }

  saturate(key: string, max: number, windowMs: number, nowMs = Date.now()): void {
    this.buckets.set(key, { count: max, resetAt: nowMs + windowMs, lastSeenAt: nowMs });
  }

  peek(key: string, max: number, nowMs = Date.now()): LocalRateLimitResult | null {
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= nowMs) return null;
    const retryAfter = Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000));
    const remaining = Math.max(0, max - current.count);
    const reset = Math.ceil(current.resetAt / 1000);
    return {
      allowed: current.count < max,
      limit: max,
      remaining,
      retryAfter,
      reset,
    };
  }

  private cleanup(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= nowMs || nowMs - bucket.lastSeenAt > this.staleAfterMs) {
        this.buckets.delete(key);
      }
    }
  }
}
