import type { Bindings } from '../index';

/**
 * Cloudflare 原生 Rate Limiting 绑定。
 *
 * 高频入口（公开读、Agent 正常上报、WebSocket 建连）只需要流量整形，按机房近似
 * 计数就够了：每次检查没有 Durable Object 往返，也不消耗 DO 的请求 / 写入额度。
 * 敏感低频入口（登录、初始化、管理员恢复、Agent 注册）同样使用原生限流 + 可选 Turnstile，
 * 未绑定或异常时退回 isolate 本地计数。
 */
export type NativeRateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

/**
 * 原生限流档位：默认 120 requests / 60s，重型历史读（如 /api/nodes/:id/metrics）用 30 requests / 60s。
 * 未配置（本地 dev / 单测）时返回 unavailable，调用方退回 isolate 本地计数，接口不会因此 500。
 */
export type NativeRateLimitTier = 120 | 30;

export type NativeRateLimitCheck =
  | { outcome: 'allowed' }
  | { outcome: 'limited' }
  | { outcome: 'unavailable' };

export function nativeRateLimiter(env: Bindings, tier: NativeRateLimitTier = 120): NativeRateLimiter | null {
  const bindingName = tier === 30 ? 'RATE_LIMIT_30' : 'RATE_LIMIT_120';
  const candidate = (env as unknown as Record<string, unknown>)[bindingName];
  return candidate && typeof (candidate as NativeRateLimiter).limit === 'function'
    ? candidate as NativeRateLimiter
    : null;
}

export async function checkNativeRateLimit(
  env: Bindings,
  bucket: string,
  key: string,
  tier: NativeRateLimitTier = 120,
): Promise<NativeRateLimitCheck> {
  const limiter = nativeRateLimiter(env, tier);
  if (!limiter) return { outcome: 'unavailable' };
  try {
    const result = await limiter.limit({ key: `${bucket}:${key}` });
    return result.success ? { outcome: 'allowed' } : { outcome: 'limited' };
  } catch {
    // 绑定故障时按“不可用”处理，调用方退回本地计数。
    return { outcome: 'unavailable' };
  }
}
