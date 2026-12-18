const RATE_LIMIT_STORAGE_PREFIX = 'rate-limit:';
const LOCKOUT_STORAGE_PREFIX = 'lockout:';
const RATE_LIMIT_MAX_BUCKETS = 5000;
const RATE_LIMIT_CLEANUP_ALARM_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_BODY_BYTES = 2 * 1024;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

interface LockoutEntry {
  failures: number;
  first_failed_at: number;
  last_failed_at: number;
  locked_until: number | null;
  revision: string;
}

export class RateLimitDOv2 {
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
    if (request.method === 'POST' && url.pathname === '/lockout/check') {
      return this.checkLockout(request);
    }
    if (request.method === 'POST' && url.pathname === '/lockout/fail') {
      return this.recordLockoutFailure(request);
    }
    if (request.method === 'POST' && url.pathname === '/lockout/clear') {
      return this.clearLockout(request);
    }
    return Response.json({ error: 'Not Found' }, { status: 404 });
  }

  private async readJsonBody<T>(request: Request): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
    const contentLength = Number(request.headers.get('Content-Length') || '0');
    if (Number.isFinite(contentLength) && contentLength > RATE_LIMIT_MAX_BODY_BYTES) {
      return { ok: false, response: Response.json({ error: 'Rate limit payload too large' }, { status: 413 }) };
    }
    let body: T;
    try {
      body = await request.json();
    } catch {
      return { ok: false, response: Response.json({ error: 'Invalid rate limit payload' }, { status: 400 }) };
    }
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > RATE_LIMIT_MAX_BODY_BYTES) {
      return { ok: false, response: Response.json({ error: 'Rate limit payload too large' }, { status: 413 }) };
    }
    return { ok: true, body };
  }

  private async checkRateLimit(request: Request): Promise<Response> {
    const parsed = await this.readJsonBody<{ bucket?: unknown; ip?: unknown; max?: unknown; windowMs?: unknown }>(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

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

  private normalizeLockoutBuckets(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim().slice(0, 160);
      if (trimmed) seen.add(trimmed);
    }
    return [...seen].slice(0, 16);
  }

  private async checkLockout(request: Request): Promise<Response> {
    const parsed = await this.readJsonBody<{ buckets?: unknown }>(request);
    if (!parsed.ok) return parsed.response;
    const buckets = this.normalizeLockoutBuckets(parsed.body.buckets);
    if (buckets.length === 0) {
      return Response.json({ states: [] });
    }
    const keys = buckets.map(bucket => `${LOCKOUT_STORAGE_PREFIX}${bucket}`);
    const entries = await this.state.storage.get<LockoutEntry>(keys);
    const states: Array<LockoutEntry & { bucket: string }> = [];
    for (const bucket of buckets) {
      const entry = entries.get(`${LOCKOUT_STORAGE_PREFIX}${bucket}`);
      if (entry) {
        states.push({ bucket, ...entry });
      }
    }
    return Response.json({ states });
  }

  private async recordLockoutFailure(request: Request): Promise<Response> {
    const parsed = await this.readJsonBody<{ buckets?: unknown; failedAtMs?: unknown }>(request);
    if (!parsed.ok) return parsed.response;
    const buckets = this.normalizeLockoutBuckets(parsed.body.buckets);
    if (buckets.length === 0) {
      return Response.json({ ok: true });
    }
    const now = Date.now();
    const rawFailedAt = Number(parsed.body.failedAtMs);
    const failedAt = Number.isFinite(rawFailedAt) && rawFailedAt > 0 ? Math.floor(rawFailedAt) : now;

    const keys = buckets.map(bucket => `${LOCKOUT_STORAGE_PREFIX}${bucket}`);
    const existing = await this.state.storage.get<LockoutEntry>(keys);
    const updates: Record<string, LockoutEntry> = {};

    for (const bucket of buckets) {
      const key = `${LOCKOUT_STORAGE_PREFIX}${bucket}`;
      const current = existing.get(key);
      const effectiveLast = current ? Math.max(failedAt, current.last_failed_at) : failedAt;
      const withinWindow = current ? (effectiveLast - current.first_failed_at <= LOCKOUT_WINDOW_MS) : false;
      const failures = withinWindow && current
        ? Math.min(current.failures, 2147483646) + 1
        : 1;
      const firstFailedAt = withinWindow && current ? current.first_failed_at : effectiveLast;
      const nextLock = failures >= 5
        ? effectiveLast + Math.min(900, 30 * Math.pow(2, Math.min(failures - 5, 5))) * 1000
        : null;
      const prevLock = current?.locked_until && current.locked_until > effectiveLast ? current.locked_until : null;
      const lockedUntil = nextLock !== null && prevLock !== null
        ? Math.max(nextLock, prevLock)
        : (nextLock ?? prevLock);

      updates[key] = {
        failures,
        first_failed_at: firstFailedAt,
        last_failed_at: effectiveLast,
        locked_until: lockedUntil,
        revision: crypto.randomUUID(),
      };
    }

    await this.state.storage.put(updates);
    await this.scheduleCleanupAlarm(now);
    return Response.json({ ok: true });
  }

  private async clearLockout(request: Request): Promise<Response> {
    const parsed = await this.readJsonBody<{ states?: unknown }>(request);
    if (!parsed.ok) return parsed.response;
    const rawStates = Array.isArray(parsed.body.states) ? parsed.body.states : [];
    const candidates: Array<{ bucket: string; revision: string }> = [];
    for (const item of rawStates) {
      if (!item || typeof item !== 'object') continue;
      const bucket = typeof (item as { bucket?: unknown }).bucket === 'string'
        ? (item as { bucket: string }).bucket.trim().slice(0, 160)
        : '';
      const revision = typeof (item as { revision?: unknown }).revision === 'string'
        ? (item as { revision: string }).revision.trim()
        : '';
      if (bucket && revision) candidates.push({ bucket, revision });
    }
    if (candidates.length === 0) {
      return Response.json({ ok: true });
    }
    const keys = candidates.map(item => `${LOCKOUT_STORAGE_PREFIX}${item.bucket}`);
    const existing = await this.state.storage.get<LockoutEntry>(keys);
    const toDelete = candidates
      .filter(item => existing.get(`${LOCKOUT_STORAGE_PREFIX}${item.bucket}`)?.revision === item.revision)
      .map(item => `${LOCKOUT_STORAGE_PREFIX}${item.bucket}`);
    if (toDelete.length > 0) {
      await this.state.storage.delete(toDelete);
    }
    return Response.json({ ok: true });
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

  private async cleanupExpiredLockouts(now: number): Promise<void> {
    try {
      const entries = await this.state.storage.list<LockoutEntry>({
        prefix: LOCKOUT_STORAGE_PREFIX,
        limit: 256,
      });
      const expired: string[] = [];
      for (const [key, value] of entries) {
        if (!value) {
          expired.push(key);
          continue;
        }
        const windowExpired = value.last_failed_at < now - LOCKOUT_WINDOW_MS;
        const lockExpired = value.locked_until === null || value.locked_until < now;
        if (windowExpired && lockExpired) {
          expired.push(key);
        }
      }
      for (let offset = 0; offset < expired.length; offset += 128) {
        await this.state.storage.delete(expired.slice(offset, offset + 128));
      }
    } catch {
      // Best effort.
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
    await this.cleanupExpiredLockouts(now);
    await this.enforceBucketLimit(now);

    try {
      const [rateEntries, lockoutEntries] = await Promise.all([
        this.state.storage.list({ prefix: RATE_LIMIT_STORAGE_PREFIX, limit: 1 }),
        this.state.storage.list({ prefix: LOCKOUT_STORAGE_PREFIX, limit: 1 }),
      ]);
      if (rateEntries.size > 0 || lockoutEntries.size > 0) {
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
