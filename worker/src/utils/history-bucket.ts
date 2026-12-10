/**
 * 历史查询的分桶口径：详情页路由与 Monitor 契约共用同一份定义，
 * 免得两处各写一套步长，档位之间对不齐。
 */

// 原始点的上限：12h 内按 60s 最小落库间隔最多 720 点，SVG 直接画完全没有压力。
// 前端的区间是 start/end 两次独立取 Date 得到的，会比名义区间多出几毫秒，
// 所以边界留 10 分钟余量，免得 12h 档被偶然判成分桶请求。
export const RAW_HISTORY_MAX_RANGE_MS = 12 * 60 * 60 * 1000 + 10 * 60 * 1000;
export const PING_ROLLUP_BUCKET_SEC = 6 * 60;

export type PingHistoryPlan = { source: 'raw' | 'rollup'; stepSec: number };

/** Monitor 与内置 Ping 共用的窗口：先吸附请求网格，再按保留期确定最终网格。 */
export function resolveHistoryWindow(
  rangeMs: number,
  requestedStepSec: number,
  rawRetentionHours: number,
  endMs = Date.now(),
  nowMs = Date.now(),
  rollupBucketSec = PING_ROLLUP_BUCKET_SEC,
): { start: string; end: string; plan: PingHistoryPlan } {
  const gridStart = (step: number) => Math.floor((Math.floor(endMs / 1000) - rangeMs / 1000) / step) * step * 1000;
  const plan = resolveHistoryPlan(rangeMs, {
    requestedStepSec,
    consumer: 'monitor',
    rangeStartMs: gridStart(requestedStepSec),
    rawRetentionHours,
    nowMs,
    rollupBucketSec,
  });
  return { start: new Date(gridStart(plan.stepSec)).toISOString(), end: new Date(endMs).toISOString(), plan };
}

/** Resolve the requested precision against available storage resolution. */
export function resolveHistoryPlan(
  rangeMs: number,
  options: {
    requestedStepSec?: number;
    consumer?: 'public' | 'monitor';
    rangeStartMs?: number;
    rawRetentionHours?: number;
    nowMs?: number;
    rollupBucketSec?: number;
  } = {},
): PingHistoryPlan {
  const nowMs = options.nowMs ?? Date.now();
  const retentionHours = Number.isFinite(options.rawRetentionHours)
    ? Math.max(48, Math.min(720, options.rawRetentionHours!)) : 168;
  const unit = options.rollupBucketSec ?? PING_ROLLUP_BUCKET_SEC;
  const rawCutoff = Math.floor((nowMs - retentionHours * 60 * 60 * 1000) / (unit * 1000)) * unit * 1000;
  const requested = options.requestedStepSec;
  const defaultStep = rangeMs > 7 * 24 * 60 * 60 * 1000 ? Math.ceil(rangeMs / 1000 / 1440 / 360) * 360
    : rangeMs > 3.5 * 24 * 60 * 60 * 1000 ? 840
    : rangeMs > RAW_HISTORY_MAX_RANGE_MS ? 360 : 0;
  const step = requested !== undefined && Number.isFinite(requested)
    ? Math.max(0, requested) : defaultStep;
  // Choose by requested resolution; retention only forces a coarser fallback
  // when the requested raw detail has already expired.
  const source = step >= unit || (options.rangeStartMs !== undefined && options.rangeStartMs < rawCutoff)
    ? 'rollup' : 'raw';
  if (source === 'raw') return { source, stepSec: step };
  return { source, stepSec: Math.max(unit, Math.ceil(step / unit) * unit) };
}

/** Keep the raw/rollup boundary shared by the built-in API and Monitor adapter. */
export function resolvePingHistoryPlan(rangeMs: number, requestedStepSec = PING_ROLLUP_BUCKET_SEC): PingHistoryPlan {
  return resolveHistoryPlan(rangeMs, { requestedStepSec });
}

/**
 * Legacy endpoints keep their short-window raw display. Coarser requests align
 * upward to complete six-minute summaries; the window endpoint uses an explicit
 * points budget instead. Neither path pads missing samples to fill the budget.
 */
export function historyBucketSec(rangeMs: number): number | null {
  return resolveHistoryPlan(rangeMs).stepSec || null;
}
