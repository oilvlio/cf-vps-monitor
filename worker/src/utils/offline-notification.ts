export const MIN_OFFLINE_AFTER_SEC = 30;
export const MAX_OFFLINE_AFTER_SEC = 86_400 + 9 * 120;
export const DEFAULT_OFFLINE_AFTER_SEC = 600;

export function normalizeOfflineRuleParams(params: Record<string, unknown> = {}) {
  const after = Number(params.offline_after_sec);
  return {
    offline_after_sec: Number.isInteger(after) && after >= MIN_OFFLINE_AFTER_SEC && after <= MAX_OFFLINE_AFTER_SEC
      ? after : DEFAULT_OFFLINE_AFTER_SEC,
    notify_never_reported: params.notify_never_reported !== false,
  };
}

export function offlineSinceMs(lastSeenMs: number, createdAt: string, notifyNeverReported: boolean): number {
  if (lastSeenMs > 0) return lastSeenMs;
  return notifyNeverReported ? Date.parse(createdAt) || 0 : 0;
}
