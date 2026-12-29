export const MIN_OFFLINE_AFTER_SEC = 30;
export const MAX_OFFLINE_AFTER_SEC = 86_400 + 9 * 120;
export const DEFAULT_OFFLINE_AFTER_SEC = 600;

function boundedLegacyInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw ?? fallback);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function normalizeOfflineRuleParams(params: Record<string, unknown> = {}) {
  if (Object.keys(params).length === 0) {
    return { offline_after_sec: DEFAULT_OFFLINE_AFTER_SEC, notify_never_reported: true };
  }
  const after = Number(params.offline_after_sec);
  const grace = boundedLegacyInt(params.grace_period_sec, 360, 30, 86_400);
  const rounds = boundedLegacyInt(params.confirm_rounds, 3, 1, 10);
  // Preserve the old first check plus the wait between confirmation checks.
  const legacyAfter = grace + (rounds - 1) * Math.min(Math.max(grace, 30), 120);
  return {
    offline_after_sec: Number.isInteger(after) && after >= MIN_OFFLINE_AFTER_SEC && after <= MAX_OFFLINE_AFTER_SEC
      ? after : legacyAfter,
    notify_never_reported: params.notify_never_reported !== false,
  };
}

export function offlineSinceMs(lastSeenMs: number, createdAt: string, notifyNeverReported: boolean): number {
  if (lastSeenMs > 0) return lastSeenMs;
  return notifyNeverReported ? Date.parse(createdAt) || 0 : 0;
}
