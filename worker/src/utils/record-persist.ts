/**
 * 空闲上报周期与落库间隔相同时，允许略早到达的报告落库，避免网络或调度抖动跳过一整个周期。
 * 容差按间隔比例缩放并设上限，限制高频上报时的额外写入。
 */

export const RECORD_PERSIST_TOLERANCE_MAX_MS = 5_000;
export const RECORD_PERSIST_TOLERANCE_RATIO = 0.05;

/** 计算某个落库间隔对应的提前量（毫秒）。 */
function recordPersistToleranceMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return 0;
  return Math.min(
    RECORD_PERSIST_TOLERANCE_MAX_MS,
    Math.floor(intervalMs * RECORD_PERSIST_TOLERANCE_RATIO),
  );
}

/**
 * 计算实际判定阈值：距上次落库达到该毫秒数即可落库。
 * 即 `interval - tolerance`，且不小于 0。
 */
function recordPersistThresholdMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return 0;
  return Math.max(0, intervalMs - recordPersistToleranceMs(intervalMs));
}

/** 距上次落库 elapsedMs 毫秒后，是否应当落库。 */
export function isRecordPersistDue(elapsedMs: number, intervalMs: number): boolean {
  if (!Number.isFinite(elapsedMs)) return false;
  return elapsedMs >= recordPersistThresholdMs(intervalMs);
}
