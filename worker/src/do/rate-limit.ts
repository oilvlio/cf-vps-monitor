const RATE_LIMIT_STORAGE_PREFIX = 'rate-limit:';
const RATE_LIMIT_MAX_BUCKETS = 5000;
const RATE_LIMIT_CLEANUP_ALARM_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_BODY_BYTES = 2 * 1024;

export class RateLimitDO {
  private state: DurableObjectState;
  private sweepCounter = 0;
  private cleanupCursor = '';

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      // 只读探针：健康检查不应写计数，否则每次检查都消耗一次 DO 写入。
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/rate-limit') {
      return this.checkRateLimit(request);
    }
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }

  private async checkRateLimit(request: Request): Promise<Response> {
    const contentLength = Number(request.headers.get('Content-Length') || '0');
    if (Number.isFinite(contentLength) && contentLength > RATE_LIMIT_MAX_BODY_BYTES) {
      return Response.json({ error: 'Rate limit payload too large' }, { status: 413 });
    }

    let body: { bucket?: unknown; ip?: unknown; max?: unknown; windowMs?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid rate limit payload' }, { status: 400 });
    }
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > RATE_LIMIT_MAX_BODY_BYTES) {
      return Response.json({ error: 'Rate limit payload too large' }, { status: 413 });
    }

    const bucket = typeof body.bucket === 'string' ? body.bucket.slice(0, 96) : '';
    const ip = typeof body.ip === 'string' ? body.ip.slice(0, 128) : '';
    const max = Number(body.max);
    const windowMs = Number(body.windowMs);
    if (!bucket || !ip || !Number.isInteger(max) || max <= 0 || !Number.isInteger(windowMs) || windowMs < 1000) {
      return Response.json({ error: 'Invalid rate limit payload' }, { status: 400 });
    }

    const now = Date.now();
    this.sweepCounter += 1;
    if (this.sweepCounter % 256 === 0) {
      await this.cleanupExpiredBuckets(now);
    }

    const key = `${RATE_LIMIT_STORAGE_PREFIX}${bucket}:${ip}`;
    const current = await this.state.storage.get<{ count: number; resetAt: number }>(key);
    const state = !current || current.resetAt <= now
      ? { count: 0, resetAt: now + windowMs }
      : current;
    const reset = Math.ceil(state.resetAt / 1000);

    // 已超限时只读不写：否则攻击流量的每一次拒绝都会再产生一次存储写入，
    // 限流器自己反而放大对共享 DO 额度的消耗。窗口内计数已经到顶，无需续写。
    if (state.count >= max) {
      return Response.json({
        allowed: false,
        retry_after: Math.max(1, Math.ceil((state.resetAt - now) / 1000)),
        limit: max,
        remaining: 0,
        reset,
      });
    }

    state.count += 1;
    await this.state.storage.put(key, state);
    // alarm 自己会续期，不必每次请求都 getAlarm()；实例重启后的第一次请求兜底调度。
    if (this.sweepCounter === 1 || this.sweepCounter % 64 === 0) {
      await this.scheduleCleanupAlarm(now);
    }
    if (this.sweepCounter % 1024 === 0) {
      await this.enforceBucketLimit(now);
    }

    const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
    const remaining = Math.max(0, max - state.count);
    return Response.json({
      allowed: true,
      retry_after: retryAfter,
      limit: max,
      remaining,
      reset,
    });
  }

  // 每次只扫描一页，避免 bucket 数量大时 list + 删除一起把 DO 卡住。
  // 游标保存在内存里，重启后从头开始；未扫到的桶过期后会在后续轮次清掉。
  private async cleanupExpiredBuckets(now: number): Promise<void> {
    const pageSize = 256;
    try {
      const entries = await this.state.storage.list<{ count: number; resetAt: number }>({
        prefix: RATE_LIMIT_STORAGE_PREFIX,
        ...(this.cleanupCursor ? { start: this.cleanupCursor } : {}),
        limit: pageSize,
      });
      const keys = [...entries.keys()];
      const expired: string[] = [];
      for (const [key, value] of entries) {
        if (!value || value.resetAt <= now) expired.push(key);
      }
      for (let offset = 0; offset < expired.length; offset += 128) {
        await this.state.storage.delete(expired.slice(offset, offset + 128));
      }
      this.cleanupCursor = keys.length >= pageSize ? keys[keys.length - 1] : '';
    } catch {
      // Best effort; active buckets overwrite themselves.
    }
  }

  private async scheduleCleanupAlarm(now: number): Promise<void> {
    try {
      const current = await this.state.storage.getAlarm();
      if (current === null) {
        await this.state.storage.setAlarm(now + RATE_LIMIT_CLEANUP_ALARM_MS);
      }
    } catch {
      // Best effort; request-triggered sweeps still run.
    }
  }

  private async enforceBucketLimit(now: number): Promise<void> {
    try {
      const entries = await this.state.storage.list<{ count: number; resetAt: number }>({
        prefix: RATE_LIMIT_STORAGE_PREFIX,
      });
      if (entries.size <= RATE_LIMIT_MAX_BUCKETS) return;

      const expired: string[] = [];
      const active: Array<{ key: string; resetAt: number }> = [];
      for (const [key, value] of entries) {
        if (!value || value.resetAt <= now) {
          expired.push(key);
        } else {
          active.push({ key, resetAt: value.resetAt });
        }
      }

      const overflow = Math.max(0, active.length - RATE_LIMIT_MAX_BUCKETS);
      const oldest = overflow > 0
        ? active.sort((a, b) => a.resetAt - b.resetAt).slice(0, overflow).map(item => item.key)
        : [];
      await Promise.all([...expired, ...oldest].map(key => this.state.storage.delete(key)));
    } catch {
      // Best effort; rate-limit correctness does not depend on compaction.
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.cleanupExpiredBuckets(now);
    await this.enforceBucketLimit(now);

    try {
      const entries = await this.state.storage.list({ prefix: RATE_LIMIT_STORAGE_PREFIX, limit: 1 });
      if (entries.size > 0) {
        await this.state.storage.setAlarm(now + RATE_LIMIT_CLEANUP_ALARM_MS);
      } else {
        await this.state.storage.deleteAlarm();
      }
    } catch {
      // If storage inspection fails, try again later.
      await this.state.storage.setAlarm(now + RATE_LIMIT_CLEANUP_ALARM_MS);
    }
  }
}
