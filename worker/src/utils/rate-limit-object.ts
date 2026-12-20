/**
 * RATE_LIMIT 对象的统一入口。
 *
 * 敏感低频入口（管理员恢复 POST、Agent 注册、setup 初始化、登录/MFA 锁定）走 DO 精确计数；
 * 高频路径走原生 Rate Limiting 绑定，Agent 鉴权失败走 isolate 本地计数。
 */

import type { Bindings } from '../index';

const RATE_LIMIT_OBJECT_SUFFIX = '-v4';

/** 已知限流对象的逻辑名。调用方只应使用这里的值。 */
export const RATE_LIMIT_OBJECT_NAMES = {
  // 敏感低频入口：管理员恢复（POST）、Agent 注册、setup 初始化、登录/MFA 锁定。
  publicApi: 'public-api',
  agentIngress: 'agent-ingress',
  setupInit: 'setup-init',
  authLockout: 'auth-lockout',
  // 健康 / 诊断探针。只读 /health，不写计数。
  healthProbe: 'health-probe',
} as const;

/** 逻辑名 → 实际对象名。 */
function rateLimitObjectName(name: string): string {
  return `${name}${RATE_LIMIT_OBJECT_SUFFIX}`;
}

function rateLimitId(namespace: Bindings['RATE_LIMIT'], name: string): DurableObjectId {
  return namespace.idFromName(rateLimitObjectName(name));
}

export function rateLimitStub(namespace: Bindings['RATE_LIMIT'], name: string, locationHint?: string) {
  const hint = typeof locationHint === 'string' && locationHint.trim()
    ? (locationHint.trim() as DurableObjectLocationHint)
    : undefined;
  return hint
    ? namespace.get(rateLimitId(namespace, name), { locationHint: hint })
    : namespace.get(rateLimitId(namespace, name));
}

export interface LockoutState {
  bucket: string;
  failures: number;
  first_failed_at: number;
  last_failed_at: number;
  locked_until: number | null;
  revision: string;
}

const localFallbackLockouts = new Map<string, LockoutState>();
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

export async function checkAuthLockout(
  env: Pick<Bindings, 'RATE_LIMIT' | 'DO_LOCATION_HINT'> | undefined,
  buckets: string[],
): Promise<Map<string, LockoutState | null>> {
  const result = new Map<string, LockoutState | null>();
  if (buckets.length === 0) return result;
  if (!env?.RATE_LIMIT) {
    for (const bucket of buckets) {
      result.set(bucket, localFallbackLockouts.get(bucket) ?? null);
    }
    return result;
  }
  const stub = rateLimitStub(env.RATE_LIMIT, RATE_LIMIT_OBJECT_NAMES.authLockout, env.DO_LOCATION_HINT);
  const response = await stub.fetch(new Request('https://do/lockout/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buckets }),
  }));
  if (!response.ok) {
    throw new Error(`Lockout check failed (${response.status})`);
  }
  const data = await response.json() as { states?: LockoutState[] };
  const byBucket = new Map((data.states ?? []).map(item => [item.bucket, item]));
  for (const bucket of buckets) {
    result.set(bucket, byBucket.get(bucket) ?? null);
  }
  return result;
}

export async function recordAuthLockoutFailure(
  env: Pick<Bindings, 'RATE_LIMIT' | 'DO_LOCATION_HINT'> | undefined,
  buckets: string[],
  failedAtMs: number,
): Promise<void> {
  if (buckets.length === 0) return;
  if (!env?.RATE_LIMIT) {
    for (const bucket of new Set(buckets)) {
      const current = localFallbackLockouts.get(bucket);
      const effectiveLast = current ? Math.max(failedAtMs, current.last_failed_at) : failedAtMs;
      const withinWindow = current ? (effectiveLast - current.first_failed_at <= LOCKOUT_WINDOW_MS) : false;
      const failures = withinWindow && current ? Math.min(current.failures, 2147483646) + 1 : 1;
      const firstFailedAt = withinWindow && current ? current.first_failed_at : effectiveLast;
      const nextLock = failures >= 5
        ? effectiveLast + Math.min(900, 30 * Math.pow(2, Math.min(failures - 5, 5))) * 1000
        : null;
      const prevLock = current?.locked_until && current.locked_until > effectiveLast ? current.locked_until : null;
      const lockedUntil = nextLock !== null && prevLock !== null
        ? Math.max(nextLock, prevLock)
        : (nextLock ?? prevLock);
      localFallbackLockouts.set(bucket, {
        bucket,
        failures,
        first_failed_at: firstFailedAt,
        last_failed_at: effectiveLast,
        locked_until: lockedUntil,
        revision: crypto.randomUUID(),
      });
    }
    return;
  }
  const stub = rateLimitStub(env.RATE_LIMIT, RATE_LIMIT_OBJECT_NAMES.authLockout, env.DO_LOCATION_HINT);
  const response = await stub.fetch(new Request('https://do/lockout/fail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buckets, failedAtMs }),
  }));
  if (!response.ok) {
    throw new Error(`Lockout record failed (${response.status})`);
  }
}

export async function clearAuthLockout(
  env: Pick<Bindings, 'RATE_LIMIT' | 'DO_LOCATION_HINT'> | undefined,
  states: LockoutState[],
): Promise<void> {
  if (states.length === 0) return;
  if (!env?.RATE_LIMIT) {
    for (const state of states) {
      if (localFallbackLockouts.get(state.bucket)?.revision === state.revision) {
        localFallbackLockouts.delete(state.bucket);
      }
    }
    return;
  }
  const stub = rateLimitStub(env.RATE_LIMIT, RATE_LIMIT_OBJECT_NAMES.authLockout, env.DO_LOCATION_HINT);
  const response = await stub.fetch(new Request('https://do/lockout/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      states: states.map(item => ({ bucket: item.bucket, revision: item.revision })),
    }),
  }));
  if (!response.ok) {
    throw new Error(`Lockout clear failed (${response.status})`);
  }
}
