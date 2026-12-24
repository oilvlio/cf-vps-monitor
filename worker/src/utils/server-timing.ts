/**
 * Server-Timing 响应头默认关闭，仅在显式配置环境变量
 * `SERVER_TIMING_ENABLED=1` 或 `true` 时下发。
 */
export function isServerTimingEnabled(
  env: { SERVER_TIMING_ENABLED?: string } | undefined,
): boolean {
  const value = env?.SERVER_TIMING_ENABLED?.trim().toLowerCase();
  return value === '1' || value === 'true';
}
