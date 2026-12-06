import type { HistoryStorageUsage } from '../db/types.ts';

export function evaluateHistoryCapacity(
  usage: Pick<HistoryStorageUsage, 'live_rows'>,
  options: { rowLimit: number; wasBlocked?: boolean },
): { blocked: boolean; rowRatio: number; rowWarning: boolean } {
  const rowRatio = usage.live_rows / options.rowLimit;
  const ratio = rowRatio;
  return {
    blocked: !Number.isFinite(ratio) || (options.wasBlocked ? ratio > 0.8 : ratio >= 1),
    rowRatio,
    rowWarning: usage.live_rows >= options.rowLimit,
  };
}
